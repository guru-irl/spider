import { removeStaleIdLock } from "@spider/herdr/sessions/id-lock";
import { probeLocalProcess } from "./local";
import { setImmediate } from "node:timers/promises";
import { dispatchPeers } from "../peer-policy";
import { assertMoveRowRoot, createLedgerGate, withLedgerOperation } from "./ledger-gate";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { spawnBrokerIfNeeded } from "@spider/intercom/broker/spawn";
import { brokerStartupCause } from "../cause-codes";
import { requestLinkBroker } from "@spider/intercom/broker/roam-link-client";
import { isLinkIdentifier } from "@spider/intercom/broker/protocol";
import { withProcessLock } from "@spider/herdr/sessions/registry";
import { isMachineId } from "../machine-id";
import { loadHerdrConfig } from "../host-config";
import { sameIntercomRoute } from "./intercom-routes";
import { localEntries, readLocal, writeLocal } from "@spider/db-core/roam/local-state";
import { parseRoamJson } from "@spider/db-core/roam/codec";
import { listStoreLinks, openLinkedStore, readStoreLink, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { openDbReadOnly } from "@spider/db-core";
import { enqueueRepoMemoryStart } from "@spider/db-core/roam/export";
import { readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import { assertMoveBinding, assertPlannedStore, isPlanned, isUnprovedSeed, nativeSeedProject, readPlan, readRelease, readRoot, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import { readSeedConflict, unresolvedDependencies } from "@spider/db-core/roam/upgrade-readback";
import { admittedSessions, admitSession, assertPeerFiltersSessions, isJoinedPair, joinUnplannedStore, repoStartNeeded } from "../unplanned-join";
import { writeSessionStart } from "@spider/db-core/roam/session-start";
import { assertPeerAdmitted, sealedThrough, upgradePlan } from "../ledger-upgrade-sync";
import type { MachineId, StoreKey } from "@spider/db-core/roam/types";
import { resolveParticipantPi } from "../launcher";
import { pullArtifact, retryMoveArtifact, stageArtifact, transferArtifact } from "../artifacts";
import { storedManifestLimits } from "../artifact-layout";
import { safeAgentOperationKind, safeCauseCode } from "../cause-codes";
import { MovePeerRefusal } from "../peer-errors";
import type { CallOptions, Peer } from "../contracts";
import { resolveControlMachine } from "../commands";
import { createRelocateJournal, errorDiagnostic, json, parseMoveStoreLinks, parseContextCapture, parseContextInstall, parseContextPlan, parseHome, parsePreparedCapture, preparedDeltaLimit, preparedHeaderLimit, parsePlacement, parsePlacementV1, parseStartupRowsProof, text, object } from "./journal";
import { createV0ArtifactTransport, createV0SyncTransport, decodeStopObservation, handleRelocateAgent, refusal, reviewLocalCheckout } from "./remote";
import { callV0 } from "./peer-call";
import { transcriptCallMs } from "./local-stop";
import { createLocalRuntime, exactHome, requestLocalStop, SessionSeedBusy, seedBusyRefusal, seedLocalWorktree } from "./local";
import { captureContextSession, installContextArrival, rebuildContextReturn, stageContextArrival, stagingRoot, stopContextSource } from "./transfer";
import { inspectNativeMoveSource, prepareNativeMoveSource, bindNativeMoveSource, nativeOriginRecord, nativeReturnLogicalPath, verifiedHubProjectPath } from "./ordinary-source";
import { assertHubOriginFree, hubBoxOrigin, parkBoxOrigin, parseBoxOrigin, type BoxOrigin } from "./box-origin";
import { assertContextMoving, assertPinnedMoveLinks, contextMovingHome, contextStoreLinks, authorizeContextDestination, inspectContextSource, localContextPlacement, moveMachineRole, nativeReturnPlacement, wireContextPlan } from "./context-placement";
import { assertParkedGeneration, assertParkedRoute, hasParkedDeparture, preparedRoute, selectParkedBase } from "./prepared-transcript";
import { expectedStartupProof, packStartupPages, prepareStartupIndex, prepareStartupRows } from "./startup-rows";
import { MoveRefusal } from "./logical-path";
import { assertMovableToolLimits } from "./launch-environment";
import type { MoveTargetRequest } from "./folder-registry";
import type { MoveSyncFence } from "../move-store-cuts";
import { legacyRecordedHomeRefusal, readExactHome, sameManagedHome } from "./home";
import type { StartMachinePorts } from "./session-start";
import type { StopMode, StopObservation } from "./session-stop-types";
import type { StopSupervisorPorts } from "./supervisor";
import type { RelocateAdapterOptions, RelocateAdapters, RelocateId, RelocatePorts, SessionId, SessionPlacement, SettledHome, V0Result, ContextRelocatePlan, MoveCapture, RunningHome, StoppedHome, InstalledSession, V0RefusalCode, PlacementV1 } from "./types";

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
  installDestination(plan: Parameters<RelocatePorts["installDestination"]>[0], captured: MoveCapture, home: SettledHome,
    cuts?: Parameters<RelocatePorts["installDestination"]>[3]): Promise<V0Result<InstalledSession>>;
  contextOnlyMove: true;
}

export interface StopMachinePorts {
  stopCapability(machineId: MachineId): Promise<V0Result<"supported" | "old-agent">>;
  ensureStopped(home: StoppedHome, mode: StopMode): Promise<V0Result<void>>;
  observe(machineId: MachineId, home: StoppedHome): Promise<V0Result<StopObservation>>;
  publishStopped(home: StoppedHome, observer: MachineId, contextMove?: true): Promise<V0Result<void>>;
  enforceLocal(home: StoppedHome): Promise<StopObservation>;
}
export type StopRelocateAdapters = RelocateAdapters & {
  ports: ExactRelocatePorts; supervisor: StopSupervisorPorts; stop: StopMachinePorts; start: StartMachinePorts;
  preflightRelay(plan: ContextRelocatePlan, target: MachineId): Promise<V0Result<void>>;
  relayDestination(target: MachineId): Promise<V0Result<void>>;
};

function transcriptTransferRefusal(message: string, reason: string) {
  const detail = errorDiagnostic(new Error(reason)).message;
  // The copy may be gone after a week, and a remote failure does not say why. Always name the way back.
  return refusal("transfer-failed", detail ? `${message} ${detail}` : message,
    "Retry with the same session and target. To undo the move instead, relocate the session back to its source machine.");
}

export function createRelocateAdapters(options: RelocateAdapterOptions): StopRelocateAdapters {
  const local=createLocalRuntime(options),journal=createRelocateJournal(options.journal,options.config.hubMachineId);
  const artifactTransport=createV0ArtifactTransport(options.transport,options.config.machineId);
  const hub=options.config.machineId===options.config.hubMachineId && options.config.role==="hub";
  async function peer(machineId:string):Promise<Peer> {
    const configured=dispatchPeers(options.config).find(p=>p.machineId===machineId);if(!configured)throw new Error("Peer not configured");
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
            dispatchPeers(options.config).some(current => sameIntercomRoute(current, handle))) {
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
  async function rpc(machineId:string,input:unknown,timeoutMs = options.limits.controlMs, pinned?: Peer):Promise<V0Result<Record<string,unknown>>> {
    if(machineId===options.config.machineId) {
      const result=await handleRelocateAgent(input,options);return result as V0Result<Record<string,unknown>>;
    }
    return callV0(options.transport,pinned ?? await peer(machineId),input,{ controlMs: timeoutMs, replyBytes: options.limits.replyBytes });
  }
  async function findBoxOrigin(id: SessionId): Promise<V0Result<BoxOrigin>> {
    const peers = dispatchPeers(options.config), found: { name: string; candidate: BoxOrigin }[] = [];
    for (const configured of peers) {
      const name = configured.alias || configured.machineId;
      try {
        const handle = await peer(configured.machineId);
        const hello = await rpc(configured.machineId, { version: 1, kind: "hello" }, options.limits.controlMs, handle);
        if (!hello.ok || hello.value.machineId !== configured.machineId) return refusal("source-unreachable", `Could not verify ${name}.`);
        if (hello.value.boxOrigin !== 1) return refusal("source-upgrade-required", `${name} has to be updated first.`);
        const result = await rpc(configured.machineId, { version: 1, kind: "origin-find", hubMachineId: options.config.hubMachineId, sessionId: id },
          options.limits.controlMs, handle);
        if (!result.ok) return result.refusal.code === "replication-disabled"
          ? refusal("replication-disabled", `Roaming is disabled on ${name}. Enable it there or forget the box, then retry.`)
          : refusal(result.refusal.code, `${name}: ${result.refusal.message}`, result.refusal.nextStep);
        if (!dispatchPeers(options.config).some(current => sameIntercomRoute(current, handle)))
          return refusal("source-unreachable", `${name} changed while the session was being checked.`);
        if (result.value.candidate !== null) found.push({ name, candidate: parseBoxOrigin(result.value.candidate, id, configured.machineId) });
      } catch { return refusal("source-unreachable", `Could not reach or verify ${name}.`, `Restore ${name} and retry relocation.`); }
    }
    if (!found.length) return refusal("session-not-found", `No box claimed the session (${peers.map(p => p.alias || p.machineId).join(", ") || "no boxes configured"}).`);
    if (found.length !== 1) return refusal("ambiguous-session", `More than one box claimed the session: ${found.map(row => row.name).join(", ")}.`);
    return { ok: true, value: found[0].candidate };
  }
  /** The machine older records name for a session without a home row of its own. */
  function recordedOwner(id: SessionId): V0Result<MachineId | undefined> {
    try {
      const legacy = options.globalDb.prepare("SELECT machine_id,move_id FROM session_homes WHERE session_id=?").get(id) as { machine_id: string; move_id: string | null } | undefined;
      if (legacy && !isMachineId(legacy.machine_id)) return refusal("home-conflict", "The legacy home has no verified owner.", "Keep the existing home and run spider roam doctor on the Mac.");
      if (legacy && legacy.move_id !== null) return { ok: false, refusal: legacyRecordedHomeRefusal };
      const location = options.globalDb.prepare("SELECT home_json FROM roam_locations WHERE session_id=?").get(id) as { home_json: string | null } | undefined;
      const known = legacy?.machine_id ?? (location?.home_json ? object(JSON.parse(location.home_json)).machineId : undefined);
      if (known !== undefined) return isMachineId(known) ? { ok: true, value: known } : refusal("home-conflict", "The source has no verified home owner.");
      return { ok: true, value: hubBoxOrigin(options, id)?.placement.machineId };
    } catch { return refusal("home-unavailable", "The source catalog could not be read safely."); }
  }
  async function initialSource(id: SessionId): Promise<V0Result<string>> {
    if (!hub) return refusal("mac-required", "Only the hub can select the initial home.", "Run spider roam relocate on the Mac.");
    try {
      const owner = recordedOwner(id);
      if (!owner.ok) return owner;
      if (owner.value !== undefined) return { ok: true, value: owner.value };
      const prepared = await prepareNativeMoveSource(id, options);
      if (!prepared.ok) return prepared;
      const native = await inspectNativeMoveSource(id, options);
      return native.ok ? { ok: true, value: options.config.machineId } : native;
    } catch { return refusal("home-unavailable", "The source catalog could not be read safely."); }
  }
  async function available(machineId:string,source:boolean,requireStopControl = false, move = false):Promise<V0Result<{ startupRows?: ContextRelocatePlan["startupRows"]; preparedTail?: 1; relayMove?: 1; boxOrigin?: 1; repoMemoryStartV1?: true; peer?: Peer }>> {
    if(machineId===options.config.machineId)return resolveParticipantPi()?{ok:true,value:{}}:refusal("destination-not-provisioned","The local pi executable is unavailable.","Install pi and spider before retrying.");
    try {
      const handle = await peer(machineId);
      const reply=await rpc(machineId,{version:1,kind:"hello"},options.limits.controlMs,handle);if(!reply.ok)return reply;
      if(reply.value.machineId!==machineId || reply.value.pi!==true || reply.value.spider!==true)return refusal("destination-not-provisioned",`The ${source?"source":"destination"} needs executable pi and spider with v0 support.`,"Install pi and spider on that machine before retrying.");
      if (move && reply.value.contextOnlyMove !== 1) {
        const name = options.config.peers.find(p => p.machineId === machineId)?.alias ?? machineId;
        return source ? refusal("source-upgrade-required", `The source box ${name} does not support context-only moves.`,
          `Upgrade the source box ${name} to a release that supports context-only moves, then retry.`)
          : refusal("destination-upgrade-required", "The destination box does not support context-only moves.",
            "Upgrade the destination box to a release that supports context-only moves, then retry.");
      }
      if (requireStopControl && reply.value.sessionStopVersion !== 1)
        return refusal("destination-not-provisioned", "The box does not support Start and Stop controls.", "Update roaming on the box, then retry Start.");
      return { ok: true, value: { peer: handle,
        ...(reply.value.startupRows === 1 && { startupRows: reply.value.startupRowPages === 1 ? 2 as const : 1 as const }),
        ...(reply.value.preparedTail === 1 && { preparedTail: 1 as const }),
        ...(reply.value.relayMove === 1 && { relayMove: 1 as const }),
        ...(reply.value.repoMemoryStartV1 === true && { repoMemoryStartV1: true as const }),
        ...(reply.value.boxOrigin === 1 && { boxOrigin: 1 as const }) } };
    }catch{return refusal(source?"source-unreachable":"destination-unreachable",`The ${source?"source":"destination"} v0 agent is unreachable.`);}
  }
  const destinationUpgradeRequired = (machine: MachineId) => refusal("destination-upgrade-required",
    `${options.config.peers.find(p => p.machineId === machine)?.alias ?? machine} has to be updated first.`);
  const cannotMoveLegacy = () => refusal("legacy-record-unconverted", "The saved relocation must be settled or converted before moving context.",
    "Run spider roam doctor and finish or undo an old move using the old release.");
  const moveFailure = (error: unknown, fallback: ReturnType<typeof refusal>) => error instanceof MoveRefusal
    ? refusal(error.code as V0RefusalCode, error.message) : fallback;
  function transferFailure(moveId: RelocateId, direction: "pull" | "push", error: unknown, fallback: string) {
    const detail = error && typeof error === "object" ? error as { causeCode?: unknown; operationKind?: unknown } : {};
    const causeCode = safeCauseCode(detail.causeCode), operationKind = safeAgentOperationKind(detail.operationKind);
    try { options.journal.record(moveId, `relocate-${direction}-error`, { ...errorDiagnostic(error),
      ...(causeCode && { causeCode }), ...(operationKind && { operationKind }) }); }
    catch { /* A diagnostic cannot replace the original refusal. */ }
    if (error instanceof MovePeerRefusal)
      return refusal(error.code, error.message, "Resolve the refusal on the box before resuming the move.");
    return moveFailure(error, refusal("transfer-failed", fallback));
  }
  async function joinMissingStores(placement: PlacementV1, machineId: MachineId, moveId: RelocateId): Promise<void> {
    if (!options.globalDb.prepare("SELECT 1 FROM roam_ledger_upgrade WHERE k='[\"plan\"]'").get()) return;
    const plan = readPlan(options.globalDb);
    const keys = placement.stores.filter(key => !isPlanned(plan, machineId, key));
    if (!keys.length) return;
    assertPeerAdmitted(options.globalDb, machineId);
    const target = dispatchPeers(options.config).find(candidate => candidate.machineId === machineId);
    if (!target) throw new Error("Unplanned destination is not enrolled");
    const repoStart = keys.some(key => {
      if (!key.startsWith("repo:")) return false;
      const link = verifyStoreLink(options.globalDb, key), db = openLinkedStore(options.globalDb, link, openDbReadOnly);
      try { assertPlannedStore(options.globalDb, key, db); return sealedThrough(db) > 0; }
      finally { db.close(); }
    });
    await assertPeerFiltersSessions(target, options.transport, options.config, repoStart);
    const links = Object.fromEntries(keys.map(key => {
      const link = readStoreLink(options.globalDb, key);
      if (!link) throw new Error("Unplanned source store is not linked");
      return [key, link.streamId];
    }));
    const transport = createV0SyncTransport(options.transport), id = randomUUID();
    const operation = { id, machineId, expectedEpoch: null, kind: "stores", args: { links } };
    const handle = await transport.resolve(target);
    if (!isDeepStrictEqual(handle, target)) throw new Error("Destination identity changed");
    const bytes = await transport.exec(handle, ["roam", "agent", JSON.stringify(operation)],
      { timeoutMs: options.limits.controlMs, maxBytes: options.limits.replyBytes });
    if (!Buffer.isBuffer(bytes) || bytes.length > options.limits.replyBytes) throw new Error("Invalid store inventory reply");
    const reply = object(parseRoamJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    const inventory = object(reply.value), linked = object(inventory.linked);
    if (reply.code !== 0 || reply.operationId !== id || inventory.protocol !== 1 || inventory.machineId !== machineId ||
        !Array.isArray(inventory.stores)) throw new Error("Unproved store inventory");
    for (const key of keys) {
      const recordKey = JSON.stringify([machineId, key]);
      const saved = readLocal<{ id: string }>(options.globalDb, "unplanned-join-operation", recordKey);
      if (Object.hasOwn(linked, key) && saved === undefined) throw new Error("Destination claims a store the hub never joined");
      if (!Object.hasOwn(linked, key) && inventory.stores.includes(key)) throw new Error("Destination store exists without a verified link");
      const operationId = options.globalDb.raw.transaction(() => {
        const saved = readLocal<{ id: string }>(options.globalDb, "unplanned-join-operation", recordKey);
        if (saved !== undefined) {
          if (!saved || typeof saved.id !== "string" || !/^v0-[a-zA-Z0-9._-]{1,120}$/.test(saved.id)) throw new Error("Invalid saved join operation");
          return saved.id;
        }
        const digest = createHash("sha256").update(recordKey).digest("hex").slice(0, 16);
        const next = `${moveId}-${digest}`;
        writeLocal(options.globalDb, "unplanned-join-operation", recordKey, { id: next });
        return next;
      }).immediate();
      const joined = await joinUnplannedStore({ config: options.config, globalDb: options.globalDb, peer: target, key, transport, operationId });
      if (key.startsWith("repo:") && joined.through > 0) {
        if (!options.ledger) throw new Error("Repository memory synchronization is unavailable");
        const link = verifyStoreLink(options.globalDb, key), db = options.ledger.open(key);
        assertPlannedStore(options.globalDb, key, db);
        enqueueRepoMemoryStart(db, options.config.hubMachineId, key, link.streamId, sealedThrough(db));
      } else if (joined.through > 0) process.stderr.write(`Roaming: ${joined.warning}\n`);
    }
  }
  async function check(request: Parameters<RelocatePorts["check"]>[0], source: SettledHome, moveId: RelocateId,
    verifyStopped?: (home: StoppedHome) => Promise<V0Result<void>>): Promise<V0Result<ContextRelocatePlan>> {
    if (!hub || moveMachineRole(options) !== "hub") return refusal("mac-required", "Relocation must run on the enrolled hub.", "Run spider roam relocate on the Mac.");
    if (!options.config.enabled) return refusal("replication-disabled", "Replication is disabled.", "Enable roaming replication, then retry relocate.");
    const destinationAvailable = await available(request.destinationMachine, false, false, true); if (!destinationAvailable.ok) return destinationAvailable;
    const sourceAvailable = await available(source.machineId, true, false, true); if (!sourceAvailable.ok) return sourceAvailable;
    if (source.state === "stopped" && verifyStopped) {
      const verified = await verifyStopped(source); if (!verified.ok) return verified;
    }
    const hubMachineId = options.config.hubMachineId;
    try {
      let placement: PlacementV1, verifiedHubProject: MoveTargetRequest["verifiedHubProject"], preparedSource: unknown;
      if (source.machineId === hubMachineId) {
        const saved = localContextPlacement(request.sessionId, options);
        if (saved) {
          verifiedHubProject = verifiedHubProjectPath(await inspectContextSource(saved, source, options));
          placement = saved;
        } else {
          const native = await inspectNativeMoveSource(request.sessionId, options); if (!native.ok) return native;
          placement = bindNativeMoveSource(native.value, source, options);
          verifiedHubProject = native.value.verifiedHubProject;
        }
      } else {
        if (request.destinationMachine !== hubMachineId)
          return refusal("home-conflict", "Return the session to its original hub folder before moving it to another box.", "Relocate the session to mac first.");
        const logicalPath = nativeReturnLogicalPath(source.sessionId, options);
        const handle = sourceAvailable.value.peer;
        const probe = sourceAvailable.value.preparedTail === 1 && hasParkedDeparture(source, options);
        const reply = await rpc(source.machineId, { version: 1, kind: "source", hubMachineId, moveId, source, ...(logicalPath && { logicalPath }),
          ...(probe && { preparedTail: 1 }) }, options.limits.controlMs, handle);
        if (!reply.ok) return reply;
        if (probe) preparedSource = reply.value.preparedSource;
        placement = parsePlacementV1(reply.value.placement);
        if (placement.nativeOrigin !== null || placement.machineId !== source.machineId || placement.sessionId !== source.sessionId)
          return refusal("home-conflict", "The box source placement has a different identity.");
      }
      if (source.machineId === hubMachineId) await assertMovableToolLimits(options.root, source.sessionId, placement.file);
      if (!placement.logicalPath) return cannotMoveLegacy();
      const release = readRelease(options.globalDb, placement.stores[0], source.sessionId);
      const upgrade = readUpgrade(options.globalDb);
      const compareRows = upgrade.kind !== "fresh" && upgrade.kind !== "noLegacy";
      if (compareRows && source.machineId !== hubMachineId) {
        const pulled = await pullSavedWork(source.machineId, placement.stores, sourceAvailable.value.peer);
        if (!pulled.ok) return pulled;
      }
      let destination: PlacementV1;
      if (request.destinationMachine === hubMachineId) {
        destination = nativeReturnPlacement(placement, options);
      } else {
        if (placement.historyMachine !== source.machineId && destinationAvailable.value.boxOrigin !== 1 ||
            !destinationAvailable.value.repoMemoryStartV1 && placement.stores.some(key => repoStartNeeded(options.globalDb, key)))
          return destinationUpgradeRequired(request.destinationMachine);
        await joinMissingStores(placement, request.destinationMachine, moveId);
        if (compareRows && source.machineId === hubMachineId) {
          const pushed = await pushSavedWork(destinationAvailable.value.peer, placement.stores);
          if (!pushed.ok) return pushed;
        }
        const target: MoveTargetRequest = { moveId, sessionId: source.sessionId, sourceMachine: source.machineId,
          expectedEpoch: source.epoch, logicalPath: placement.logicalPath, stores: placement.stores, ...(verifiedHubProject && { verifiedHubProject }),
          ...(placement.historyMachine !== source.machineId && { historyMachine: placement.historyMachine }), ...(compareRows && { requireLinks: true }) };
        const reply = await rpc(request.destinationMachine, { version: 1, kind: "destination", hubMachineId, target }); if (!reply.ok) return reply;
        destination = parsePlacementV1(reply.value.placement);
        if (destination.machineId !== request.destinationMachine || destination.nativeOrigin !== null)
          return refusal("home-conflict", "The destination returned a different placement.");
      }
      // Released moves need a contiguous cursor. Compared moves need every row.
      // Sparse startup rows provide neither guarantee.
      const startupRows = source.machineId === hubMachineId && !release && !compareRows ? destinationAvailable.value.startupRows : undefined;
      if (startupRows) prepareStartupIndex(placement, options);
      const plan = parseContextPlan({ version: 1, moveId, source, sourcePlacement: placement, destinationPlacement: destination,
        startedAt: options.clock.now(), ...(startupRows && { startupRows }), ...(compareRows && { compareRows: true }) });
      const handle = sourceAvailable.value.peer;
      if (sourceAvailable.value.preparedTail === 1 && handle && preparedSource && dispatchPeers(options.config).some(p => sameIntercomRoute(p, handle))) {
        const hint = object(preparedSource), { size, headerBytes } = hint;
        if (typeof size !== "number" || !Number.isSafeInteger(size) || size > options.limits.sessionBytes ||
            typeof headerBytes !== "number" || !Number.isSafeInteger(headerBytes) || headerBytes < 1 || headerBytes > preparedHeaderLimit || size <= headerBytes)
          throw new Error("Invalid prepared source observation");
        const base = selectParkedBase(plan, preparedRoute(handle), options);
        if (base && size - headerBytes >= base.bodyBytes && size - base.bodyBytes <= preparedDeltaLimit)
          return { ok: true, value: parseContextPlan({ ...plan, preparedBase: base }) };
      }
      return { ok: true, value: plan };
    } catch (error) {
      return error instanceof SessionSeedBusy ? seedBusyRefusal(error) : moveFailure(error,
        refusal("home-unavailable", "The exact session placement or store pair could not pass the move check."));
    }
  }
  async function sync(machineId: string, contextMove = false): Promise<V0Result<void>> {
    if (machineId === options.config.machineId) return { ok: true, value: undefined };
    try {
      if (contextMove) {
        if (!options.sync.syncGlobal) return refusal("sync-failed", "Context home publication requires global synchronization.");
        await options.sync.syncGlobal(await peer(machineId));
      } else if ((await options.sync.sync(machineId)).some(result => result.code !== 0))
        return refusal("sync-failed", "Row synchronization did not complete.");
      return { ok: true, value: undefined };
    } catch { return refusal("sync-failed", "The peer's global rows could not be synchronized."); }
  }
  async function pushSavedWork(handle: Peer | undefined, stores: readonly StoreKey[]): Promise<V0Result<void>> {
    try {
      if (!handle || !options.sync.syncGlobal || !options.sync.syncMoveCuts || !options.ledger) throw new Error("Destination synchronization is unavailable");
      await options.sync.syncGlobal(handle);
      const cuts = stores.map(key => {
        const link = verifyStoreLink(options.globalDb, key), db = options.ledger!.open(key);
        const identity = readScopedStoreIdentity(db), hubMachineId = options.config.hubMachineId;
        if (identity.store.machineId !== hubMachineId || identity.store.storeKey !== key || identity.store.stream !== link.streamId)
          throw new Error("Source store identity changed");
        const through = db.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get() as number;
        return { key, sender: hubMachineId, streamId: link.streamId, through };
      });
      await options.sync.syncMoveCuts(handle, "push", cuts);
      return { ok: true, value: undefined };
    } catch { return refusal("home-unavailable", "The destination's saved work could not be synchronized before the move."); }
  }
  /** Fetch everything the box has saved by now. A round that is already running may have listed its rows earlier. */
  async function pullSavedWork(machineId: string, stores: readonly StoreKey[], handle?: Peer): Promise<V0Result<void>> {
    try {
      if (!handle || !options.sync.syncGlobal || !options.sync.syncMoveCuts) throw new Error("Source synchronization is unavailable");
      // The box names its stores itself. Take rows only for the ones it was joined to, as every round does.
      const plan = upgradePlan(options.globalDb);
      for (const key of stores) if (plan && !isPlanned(plan, machineId, key) &&
          !isJoinedPair(options.globalDb, machineId, key, verifyStoreLink(options.globalDb, key).streamId)) throw new Error("The box was never joined to this store");
      await options.sync.syncGlobal(handle);
      const cuts = [];
      for (const key of stores) {
        const id = randomUUID();
        const reply = await rpc(machineId, { version: 1, kind: "data", operation: {
          id, machineId, expectedEpoch: null, kind: "inventory", args: { storeKey: key },
        } }, options.limits.controlMs, handle);
        if (!reply.ok) throw new Error("Source inventory unavailable");
        const outcome = object(reply.value.outcome), inventory = object(outcome.value);
        if (outcome.code !== 0 || outcome.operationId !== id || inventory.machineId !== machineId ||
            inventory.storeKey !== key || !isMachineId(inventory.stream) || inventory.roamable !== true ||
            typeof inventory.through !== "number" || !Number.isSafeInteger(inventory.through) || inventory.through < 0 ||
            plan?.holders.some(holder => holder.machine === machineId && holder.key === key && holder.stream !== inventory.stream))
          throw new Error("Source inventory identity changed");
        cuts.push({ key, sender: machineId, streamId: inventory.stream, through: inventory.through });
      }
      await options.sync.syncMoveCuts(handle, "pull", cuts);
      return { ok: true, value: undefined };
    } catch (error) {
      if (error instanceof Error && error.message === "Ledger holder unavailable")
        return refusal("home-unavailable", "A copy of this project is missing or unavailable on one of its machines.",
          "Run spider roam doctor on the hub, then retry the move.");
      return refusal("home-unavailable", "The box's saved work could not be synchronized before the move.");
    }
  }
  const fence = (plan: ContextRelocatePlan): MoveSyncFence => ({ hubMachineId: options.config.hubMachineId, moveId: plan.moveId, movingEpoch: plan.source.epoch + 1 });
  const contextRpc = (machine: string, kind: string, plan: ContextRelocatePlan, fields: Record<string, unknown> = {}, pinned?: Peer) => {
    const { controlMs, readyMs } = options.limits;
    const timeout = ["capture", "stage-transcript", "install"].includes(kind) ? transcriptCallMs(options.limits)
      : kind === "stop" ? readyMs + controlMs : controlMs;
    return rpc(machine, { version: 1, kind, hubMachineId: options.config.hubMachineId, plan: wireContextPlan(plan), ...fields }, timeout, pinned);
  };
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
    async publishStopped(home, observer, contextMove) {
      let disabled = false;
      if (contextMove) await sync(observer, true);
      else if (observer !== sourceMachine) {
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
      const timeout = transcriptCallMs(options.limits);
      try{const result=await rpc(machineId,{version:1,kind:"locate",sessionId:id},timeout);if(!result.ok)return result;const placement=parsePlacement(result.value.placement);return placement.machineId===machineId && placement.sessionId===id?{ok:true,value:placement}:refusal("destination-copy-missing","The remote copy has a different identity.");}catch{return refusal("destination-copy-missing","No verified destination copy is available.");}
    },
    async publishHome(home:Parameters<RelocatePorts["publishHome"]>[0],machineId:string,strict = false, contextMove = false):Promise<V0Result<void>> {
      if (machineId === sourceMachine) {
        if (!strict) return local.publishHome(home, machineId);
        return sameManagedHome(await options.homes.read(home.sessionId), home)
          ? { ok: true, value: undefined } : refusal("sync-failed", "The exact running home is not present locally.");
      }
      const synchronized=await sync(machineId,contextMove);if(!synchronized.ok)return synchronized;
      try{const reply=await rpc(machineId,{version:1,kind:"home",sessionId:home.sessionId});if(!reply.ok)return reply;const observed=reply.value.home===null?null:parseHome(reply.value.home);return (strict ? sameManagedHome(observed,home) : exactHome(observed,home))?{ok:true,value:undefined}:refusal("sync-failed","The peer has not replicated the exact requested home.");}catch{return refusal("sync-failed","The peer home could not be read back.");}
    },
    async finalizeArrival(home: SettledHome, placement: SessionPlacement): Promise<V0Result<void>> {
      if (placement.version !== 1 || home.moveId === null) return { ok: true, value: undefined };
      if (home.machineId === sourceMachine) return local.finalizeArrival(home, placement);
      try {
        const timeout = transcriptCallMs(options.limits);
        const reply = await rpc(home.machineId, { version: 1, kind: "finalize-arrival", hubMachineId: options.config.hubMachineId, home, placement }, timeout);
        return reply.ok ? { ok: true, value: undefined } : reply;
      } catch { return refusal("start-pending", "The committed arrival note has not been confirmed on its machine."); }
    },
    async activate(home:RunningHome,placement:SessionPlacement,alreadyPublished = false):Promise<V0Result<void>> {
      if(home.machineId===options.config.machineId)return local.activate(home,placement);
      if (!alreadyPublished) { const synchronized=await sync(home.machineId);if(!synchronized.ok)return synchronized; }
      try{const reply=await rpc(home.machineId,{version:1,kind:"activate",home,placement});return reply.ok?{ok:true,value:undefined}:reply;}catch{return refusal("install-failed","The destination membership could not be activated.");}
    },
    async start(home:RunningHome,placement:SessionPlacement):Promise<V0Result<{terminal:string}>> {
      if (home.machineId === options.config.machineId) return local.start(home, placement, { waitForSessionRow: true });
      const timeout = transcriptCallMs(options.limits);
      try{const reply=await rpc(home.machineId,{version:1,kind:"start",home,placement},timeout);if(!reply.ok)return reply;text(reply.value.terminal);return {ok:true,value:{terminal:reply.value.terminal}};}catch{return refusal("start-pending","The destination launch reply is pending.");}
    },
    async confirm(home:RunningHome,placement:SessionPlacement,exact?:true,admitted?:true):Promise<V0Result<{terminal:string}>> {
      if (placement.version === 1) exact = true;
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
    if(machineId===options.config.machineId)return (await local.owner(id, undefined, "start")).kind==="free";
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
        const timeout = transcriptCallMs(options.limits);
        const reply = await rpc(home.machineId, { version: 1, kind: "review-config", sourceMachine, home, generation }, timeout);
        return reply.ok ? { ok: true, value: undefined } : reply;
      } catch {
        return refusal("source-unreachable", "The box did not acknowledge the config review.", "Check spider roam status before retrying Start.");
      }
    },
    publishHome: (home, machine) => machines.publishHome(home, machine, true, true),
    finalizeArrival: machines.finalizeArrival,
    activate: (home, placement) => machines.activate(home, placement, placement.version === 1),
    start: machines.start,
    confirm: (home, placement, exact) => machines.confirm(home, placement, exact, true),
    async ownerFree(home, placement) {
      try {
        if (home.machineId === sourceMachine) return (await local.owner(home.sessionId, placement, "start")).kind === "free";
        return await ownerAt(home.machineId, home.sessionId);
      } catch { return false; }
    },
  };
  const ledgerGate = createLedgerGate(options.globalDb, options.ledger);
  const shared={verifyLedger: async (...args: Parameters<typeof ledgerGate>) => {
    const [request, , stage] = args;
    if (stage === "initialize") {
      const saved = hubBoxOrigin(options, request.sessionId);
      if (saved) {
        const current = await findBoxOrigin(request.sessionId);
        if (!current.ok) return current;
        if (!isDeepStrictEqual(saved, current.value)) return refusal("home-conflict", "The box session changed before its first home was written.");
      }
    }
    return ledgerGate(...args);
  },homes:options.homes,newMoveId:()=>`v0-${randomUUID()}` as RelocateId,withSession:async<T>(id:SessionId,run:()=>Promise<T>):Promise<T>=>{
    if(!hub)throw new Error("Only the hub may mutate a v0 home");return withProcessLock(join(options.root,"roam","v0-locks"),id,() => withLedgerOperation(run),{timeoutMs:options.limits.controlMs});
  },...machines};
  const ports:ExactRelocatePorts={...shared,journal,initialSource,check,contextOnlyMove:true,
    async prepareFirstMove(request, home) {
      if (!hub || !options.config.enabled || !options.ledger) return { ok: true, value: undefined };
      if (!home) {
        const native = await inspectNativeMoveSource(request.sessionId, options);
        if (!native.ok && native.refusal.code === "session-not-found") {
          try { await removeStaleIdLock(join(options.root, "herdr"), request.sessionId, probeLocalProcess); await assertHubOriginFree(options, request.sessionId); }
          catch { return refusal("session-busy", "The session ID is occupied or cannot be checked on the Mac.", "Close the Mac owner, then retry the move."); }
          const found = await findBoxOrigin(request.sessionId);
          if (!found.ok) return found;
          if (found.value.stopped) {
            const name = options.config.peers.find(p => p.machineId === found.value.placement.machineId)?.alias ?? found.value.placement.machineId;
            return refusal("home-unavailable", `This session is stopped on ${name}.`, `Start it on ${name} first, then retry the move.`);
          }
          try { parkBoxOrigin(found.value, options); }
          catch (error) { return moveFailure(error, refusal("source-binding-unproved", "The linked hub landing could not be verified.")); }
          const source = found.value.placement, reached = await available(source.machineId, true);
          return reached.ok ? pullSavedWork(source.machineId, source.stores, reached.value.peer) : reached;
        }
      } else {
        const born = hubBoxOrigin(options, request.sessionId);
        if (born && home.machineId === born.placement.machineId && home.epoch === 1 && home.state === "running" && !home.moveId) {
          const published = await machines.publishHome(home, home.machineId, true, true);
          if (!published.ok) return published;
        }
      }
      if (home && home.machineId !== sourceMachine && home.state === "running" && home.epoch === 1 && !home.moveId) {
        try {
          if ("manifest" in readUpgrade(options.globalDb)) {
            const plan = readPlan(options.globalDb), root = request.sessionId;
            const released = plan.holders.some(pin => pin.machine === plan.hub && pin.key.startsWith("worktree:") && readRelease(options.globalDb, pin.key, root));
            const present = released || listStoreLinks(options.globalDb).some(link => link.key.startsWith("worktree:") &&
              lstatSync(link.file, { throwIfNoEntry: false }) && options.ledger!.open(link.key).prepare("SELECT 1 FROM sessions WHERE id=?").get(root));
            if (!present) return refusal("home-unavailable", "This box session can't move yet. Nothing was stopped.",
              "Keep the agent on the box. Moving new box folders is not supported yet.");
          }
        } catch { return refusal("home-unavailable", "The source store could not be checked. Nothing was stopped.",
          "Keep the agent on the box and run spider roam doctor on the hub."); }
      }
      if (request.destinationMachine === sourceMachine || home &&
          (home.machineId !== sourceMachine || home.state === "moving")) return { ok: true, value: undefined };
      try {
        if (!("manifest" in readUpgrade(options.globalDb))) return { ok: true, value: undefined };
        const plan = readPlan(options.globalDb), root = request.sessionId;
        const released = plan.holders.some(pin => pin.machine === plan.hub && pin.key.startsWith("worktree:") && readRelease(options.globalDb, pin.key, root));
        const candidatesFor = () => listStoreLinks(options.globalDb).filter(link => link.key.startsWith("worktree:") &&
          lstatSync(link.file, { throwIfNoEntry: false })).flatMap(link => {
          const db = options.ledger!.open(link.key);
          return db.prepare("SELECT 1 FROM sessions WHERE id=?").get(root) ? [{ key: link.key, db }] : [];
        });
        let candidates = candidatesFor();
        if (!candidates.length) {
          if (!home) {
            const owner = recordedOwner(root);
            if (!owner.ok) return owner;
            if (owner.value !== undefined && owner.value !== sourceMachine)
              return refusal("home-conflict", "Another machine owns this session.", "Run spider roam doctor on the Mac.");
            // An older or offline destination has to be noticed before stores are created.
            const ready = await available(request.destinationMachine, false, false, true);
            if (!ready.ok) return ready;
            const target = dispatchPeers(options.config).find(candidate => candidate.machineId === request.destinationMachine);
            if (!target) return refusal("destination-not-provisioned", "The destination is not an enrolled machine.");
            await assertPeerFiltersSessions(target, options.transport, options.config);
            const prepared = await prepareNativeMoveSource(root, options);
            if (!prepared.ok) return prepared;
          }
          const native = await inspectNativeMoveSource(root, options);
          if (!native.ok) return native;
          const source = home ?? { sessionId: root, machineId: sourceMachine, epoch: 1, state: "running" as const,
            destination: null, moveId: null, updatedAt: 0 };
          bindNativeMoveSource(native.value, source, options);
          candidates = candidatesFor();
        }
        if (candidates.length !== 1) return { ok: true, value: undefined };
        const candidate = candidates[0], candidateProof = readUpgrade(candidate.db);
        const nativeOriginal = candidateProof.kind === "native" && !plan.holders.some(pin => pin.key === candidate.key) &&
          candidateProof.sessions?.includes(root) === true;
        if (!released && !nativeOriginal && !isUnprovedSeed(candidate.db, candidate.key, root)) return { ok: true, value: undefined };
        if (nativeOriginal) {
          const project = nativeSeedProject(candidate.db);
          if (!project) throw new Error("Native conversion proof is unavailable");
          const original = readRoot(candidate.db, project, root);
          if (original.kind !== "native" || original.owner.project !== project || original.owner.root !== root)
            throw new Error("Native root proof is unavailable");
        }
        if (listStoreLinks(options.globalDb).some(link => link.key.startsWith("worktree:") && !lstatSync(link.file, { throwIfNoEntry: false })) &&
            !options.globalDb.prepare("SELECT 1 FROM session_bindings WHERE session_id=?").get(root) &&
            readLocal(options.globalDb, nativeOriginRecord, root) === undefined) {
          const native = await inspectNativeMoveSource(root, options);
          if (!native.ok) return native;
          const source = home ?? { sessionId: root, machineId: sourceMachine, epoch: 1, state: "running" as const,
            destination: null, moveId: null, updatedAt: 0 };
          if (bindNativeMoveSource(native.value, source, options).stores[0] !== candidates[0].key)
            return refusal("home-unavailable", "The source store could not be checked. Nothing was stopped.");
        }
        if (released || nativeOriginal) {
          const { db, key } = candidates[0];
          if (readSeedConflict(db, key, sourceMachine, root)) throw new Error("Unverified converted root");
          if (released) {
            if (!readRelease(options.globalDb, key, root)) throw new Error("Unverified converted root");
            assertMoveBinding(options.globalDb, db, root);
          }
          for (const [store, storeKey] of [[options.globalDb, "global"], [db, key]] as const) {
            const gaps = unresolvedDependencies(store, storeKey);
            if (gaps.all || gaps.roots.has(root) || localEntries(store, "bulk-apply").length) throw new Error("Unresolved delivery");
          }
        }
        const checkHome = async () => {
          if (!isDeepStrictEqual(await options.homes.read(root), home)) throw new Error("Session home changed during preparation");
        };
        await checkHome();
        let placement = localContextPlacement(root, options);
        if (!placement) {
          const native = await inspectNativeMoveSource(root, options);
          if (!native.ok) return native;
          const source = home ?? { sessionId: root, machineId: sourceMachine, epoch: 1, state: "running" as const,
            destination: null, moveId: null, updatedAt: 0 };
          placement = bindNativeMoveSource(native.value, source, options);
        }
        if (placement.stores[0] !== candidates[0].key) throw new Error("Session store changed during preparation");
        await checkHome();
        await joinMissingStores(placement, request.destinationMachine, `v0-${randomUUID()}` as RelocateId);
        await checkHome();
        if (nativeOriginal) {
          if (!home || home.state === "running" && home.epoch === 1 && !home.moveId)
            await seedLocalWorktree(candidate.db, candidate.key, root, 1, options, checkHome);
          assertMoveRowRoot(candidate.db, candidate.key, root);
        }
        const link = verifyStoreLink(options.globalDb, candidates[0].key);
        const joined = !isPlanned(plan, request.destinationMachine, link.key) &&
          isJoinedPair(options.globalDb, request.destinationMachine, link.key, link.streamId);
        if (joined) {
          if (!options.sync.prepareJoinedSession) throw new Error("Joined store admission is unavailable");
          await options.sync.prepareJoinedSession(await peer(request.destinationMachine), link.key, link.streamId);
          await checkHome();
        }
        const sessions = admittedSessions(options.globalDb, request.destinationMachine, link.key, link.streamId);
        if (joined && sessions === null) throw new Error("Joined store admission is unavailable");
        if (sessions !== null && !Object.hasOwn(sessions, root)) {
          // A converted first home may need its first seed started or resumed.
          if (released && (!home || home.state === "running" && home.epoch === 1 && !home.moveId) &&
              (!candidate.db.prepare("SELECT 1 FROM roam_versions WHERE entity='sessions' AND row_key=?").get(root) ||
               candidate.db.prepare("SELECT 1 FROM roam_seed_progress WHERE session_id=? AND complete=0 LIMIT 1").get(root))) {
            await seedLocalWorktree(candidate.db, candidate.key, root, 1, options, checkHome, true);
            await checkHome();
          }
          let admitted = false;
          for (let attempt = 0; attempt < 3; attempt++) {
            const start = await writeSessionStart(candidates[0].db, { globalDb: options.globalDb, key: link.key, root,
              epoch: home?.epoch ?? 1, machine: request.destinationMachine, reusable: () => false,
              pause: async () => { await setImmediate(); await checkHome(); } });
            await checkHome();
            if (admitSession(options.globalDb, request.destinationMachine, link.key, link.streamId, root, start) === "admitted") {
              admitted = true;
              break;
            }
          }
          if (!admitted) return refusal("home-unavailable", "The session changed while preparing the move. Please retry.");
        } else if (sessions === null && (!home || home.state === "running" && home.epoch === 1 && !home.moveId)) {
          await seedLocalWorktree(candidates[0].db, candidates[0].key, root, 1, options, checkHome);
        }
        await checkHome();
        return { ok: true, value: undefined };
      } catch (error) {
        if (error instanceof SessionSeedBusy) return seedBusyRefusal(error);
        if (error instanceof MoveRefusal) return refusal(error.code as V0RefusalCode, error.message);
        return refusal("home-unavailable", "The session could not be prepared for its first move.",
          "Run spider roam doctor on the hub before retrying.");
      }
    },
    publishHome: (home, machine) => machines.publishHome(home, machine, true, true),
    activate: (home, placement) => machines.activate(home, placement, placement.version === 1),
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
    async stopSource(plan, moving, undo) {
      if (plan.version !== 1) return cannotMoveLegacy();
      if (plan.source.machineId === sourceMachine) return stopContextSource(plan, options, local);
      try {
        if (!sameManagedHome(await options.homes.read(plan.source.sessionId), moving))
          return refusal("home-conflict", "The moving home changed before Stop.");
        const handle = plan.preparedBase && !undo ? await peer(plan.source.machineId) : undefined;
        if (handle) assertParkedRoute(plan, dispatchPeers(options.config), handle);
        if (plan.preparedBase && !undo) {
          try { assertParkedGeneration(plan.destinationPlacement.file, plan.preparedBase); }
          catch { return refusal("transfer-failed", "The parked transcript changed before Stop. Undo this return and try again."); }
        }
        if (plan.preparedBase) assertContextMoving(plan, options);
        const stopped = await contextRpc(plan.source.machineId, "stop", plan, {}, handle);
        return stopped.ok ? { ok: true, value: undefined } : stopped;
      } catch (error) { return moveFailure(error, refusal("source-unreachable", "The source Stop acknowledgment is unavailable.")); }
    },
    async pullSource(plan) {
      if (plan.version !== 1) return cannotMoveLegacy();
      if (plan.source.machineId === sourceMachine) return captureContextSession(plan, options, local);
      try {
        const handle = plan.preparedBase ? await peer(plan.source.machineId) : undefined;
        if (handle) {
          assertContextMoving(plan, options);
          assertParkedRoute(plan, dispatchPeers(options.config), handle);
        }
        const guard = () => {
          assertContextMoving(plan, options);
          assertPinnedMoveLinks(plan, "destination", options);
          if (handle) assertParkedRoute(plan, dispatchPeers(options.config), handle);
        };
        const reply = await contextRpc(plan.source.machineId, "capture", plan, {}, handle);
        if (!reply.ok) return reply;
        const captured = parseContextCapture(reply.value.captured, plan), p = handle ?? await peer(plan.source.machineId);
        const prepared = plan.preparedBase ? parsePreparedCapture(reply.value.prepared, plan, captured) : undefined;
        await authorizeContextDestination(plan, options);
        if (!options.sync.syncMoveCuts) throw new Error("Context cut synchronization is unavailable");
        await options.sync.syncMoveCuts(p, "pull", captured.sourceCuts, { fence: fence(plan), beforeAccept: guard });
        const manifest = prepared?.delta ?? captured.transcriptArtifact;
        const transport = prepared ? { ...artifactTransport,
          async resolve(candidate: Peer) {
            guard();
            // Reuse the handle that returned the frozen capture. Do not silently reconnect a changed core mid-attempt.
            if (candidate !== p) throw new Error("The prepared source handle changed during pull");
            return p;
          },
          async read(candidate: Peer, path: string, call: CallOptions) {
            guard();
            assertParkedRoute(plan, dispatchPeers(options.config), candidate);
            return artifactTransport.read(candidate, path, call);
          },
        } : artifactTransport;
        const pulled = await retryMoveArtifact(limits => {
          guard();
          return pullArtifact(p, manifest, { transport, journal: options.journal, root: stagingRoot(options),
            limits, operationId: `${plan.moveId}-pull-session`, movePriority: true });
        }, options.limits, options.clock);
        if (pulled.code !== 0 || !pulled.value) return transcriptTransferRefusal("The exact source transcript could not be pulled.", pulled.reason);
        if (prepared) {
          guard();
          await rebuildContextReturn(plan, captured, prepared, pulled.value.file, options);
          guard();
        } else {
          await stageArtifact(pulled.value.file, "session", storedManifestLimits(manifest, options.limits), { root: stagingRoot(options), artifactId: manifest.id });
        }
        return { ok: true, value: captured };
      } catch (error) {
        return transferFailure(plan.moveId, "pull", error, "The stopped source transcript and required rows could not be pulled.");
      }
    },
    async pushDestination(plan, captured, cuts) {
      if (plan.version !== 1 || !("sourceCuts" in captured) || !cuts) return cannotMoveLegacy();
      const machine = plan.destinationPlacement.machineId;
      if (machine === sourceMachine) return stageContextArrival(plan, captured, options);
      try {
        assertContextMoving(plan, options);
        const published = await machines.publishHome(contextMovingHome(plan), machine, true, true);
        if (!published.ok) return published;
        const authorized = await contextRpc(machine, "authorize", plan, plan.startupRows ? { cuts } : {});
        if (!authorized.ok) return authorized;
        const links = parseMoveStoreLinks(authorized.value.links, plan.destinationPlacement);
        const p = await peer(machine), move = fence(plan);
        for (const cut of cuts.filter(cut => cut.key.startsWith("repo:") && cut.sender === options.config.hubMachineId)) {
          const link = verifyStoreLink(options.globalDb, cut.key);
          if (isJoinedPair(options.globalDb, machine, cut.key, link.streamId)) {
            if (!options.ledger) throw new Error("Repository memory synchronization is unavailable");
            const db = options.ledger.open(cut.key), seal = sealedThrough(db);
            const end = enqueueRepoMemoryStart(db, options.config.hubMachineId, cut.key, link.streamId, seal);
            if (cut.through < end) {
              if (!options.sync.syncMoveCuts) throw new Error("Repository memory synchronization is unavailable");
              assertContextMoving(plan, options);
              assertPinnedMoveLinks(plan, "source", options);
              await options.sync.syncMoveCuts(p, "push", [{ ...cut, through: end }], { fence: move });
            }
          }
          if (plan.startupRows && repoStartNeeded(options.globalDb, cut.key) && authorized.value.repoMemoryStartV1 !== true)
            return refusal("destination-upgrade-required", "The destination has to be updated first.");
        }
        const prior = options.journal.read(plan.moveId).find(row => row.action === "relocate-receiver-links");
        if (prior && !isDeepStrictEqual(prior.result.links, links))
          return refusal("store-link-conflict", "The receiving store links changed since authorization.");
        if (!prior) options.journal.record(plan.moveId, "relocate-receiver-links", json({ links }));
        const startup = plan.startupRows && prepareStartupRows(plan, captured, cuts, links, authorized.value.startupPins, options,
          authorized.value.memoryReplayV1 === true);
        const transport = { ...artifactTransport, exec: (peer: Peer, argv: readonly string[], call: CallOptions) =>
          artifactTransport.exec(peer, argv, { ...call, move }) };
        const manifest = captured.transcriptArtifact;
        const pushed = await retryMoveArtifact(limits => {
          assertContextMoving(plan, options);
          return transferArtifact(p, manifest, { transport, journal: options.journal, root: stagingRoot(options),
            limits, operationId: `${plan.moveId}-push-session`, movePriority: true });
        }, options.limits, options.clock);
        if (pushed.code !== 0) return transcriptTransferRefusal("The exact destination transcript could not be staged.", pushed.reason);
        const staged = await contextRpc(machine, "stage-transcript", plan, { captured });
        if (!staged.ok) return staged;
        if (startup) {
          assertContextMoving(plan, options);
          assertPinnedMoveLinks(plan, "source", options);
          const { capture } = startup.proof;
          let sent: Awaited<ReturnType<typeof contextRpc>>;
          if (plan.startupRows === 2) {
            const { manifest, offer, pages } = packStartupPages(plan, cuts, capture, startup.frames);
            const admitted = await contextRpc(machine, "startup-rows-begin", plan, { cuts, capture, manifest });
            if (!admitted.ok) return admitted;
            if (admitted.value.offer !== offer) throw new Error("Startup reply names a different offer");
            for (const [index, bytes] of pages.entries()) {
              assertContextMoving(plan, options);
              const page = await contextRpc(machine, "startup-rows-page", plan, { offer, index, bytes: bytes.toString("base64") });
              if (!page.ok) return page;
              if (page.value.offer !== offer || page.value.index !== index) throw new Error("Startup reply names a different page");
            }
            assertContextMoving(plan, options);
            assertPinnedMoveLinks(plan, "source", options);
            sent = await contextRpc(machine, "startup-rows-finish", plan, { offer });
          } else {
            sent = await contextRpc(machine, "startup-rows", plan, { cuts, capture, frames: startup.frames });
          }
          if (!sent.ok) return sent;
          if (!isDeepStrictEqual(parseStartupRowsProof(sent.value.startupRows), startup.proof)) throw new Error("Startup reply names different frames");
          return { ok: true, value: undefined };
        }
        if (!options.sync.syncMoveCuts) throw new Error("Context cut synchronization is unavailable");
        // Repo first: the project batch may be the last thing arrival needs.
        await options.sync.syncMoveCuts(p, "push", [...cuts].reverse(), { fence: move });
        return { ok: true, value: undefined };
      } catch (error) {
        return transferFailure(plan.moveId, "push", error, "The destination transcript and required rows could not be pushed.");
      }
    },
    async installDestination(plan, captured, home, cuts) {
      if (plan.version !== 1 || !("sourceCuts" in captured) || !cuts) return cannotMoveLegacy();
      if (home.machineId === sourceMachine) return installContextArrival(plan, captured, cuts, home, options);
      try {
        const links = parseMoveStoreLinks(options.journal.read(plan.moveId).find(row => row.action === "relocate-receiver-links")?.result.links,
          plan.destinationPlacement);
        const startupRows = expectedStartupProof(plan, cuts, captured, links, options);
        const result = await contextRpc(home.machineId, "install", plan, { captured, home, cuts, ...(startupRows && { startupRows }) });
        if (!result.ok) return result;
        const installed = parseContextInstall(result.value.installed, plan, captured, cuts);
        const { proof } = installed;
        const observed = proof.startupRows ? { capture: proof.startupRows.capture, digests: proof.startupRows.digests } : undefined;
        const installedLinks = proof.startupRows ? proof.stores : proof.stores.map(({ cursor: _cursor, ...link }) => link);
        if (!isDeepStrictEqual(observed, startupRows) || !isDeepStrictEqual(installedLinks, links))
          return refusal("install-failed", "The install proof names different receiving stores or startup rows than authorized.");
        return { ok: true, value: installed };
      } catch { return refusal("install-failed", "The exact receiving-store proof could not be read back."); }
    },
  };
  const supervisor: StopSupervisorPorts = {
    machineId:sourceMachine,clock:options.clock,entries:local.entries,owner:id=>local.owner(id,undefined,"start"),
    stop:id=>local.stop(id),stopStopped:local.enforceStopped,finalizeArrival:local.finalizeArrival,activate:local.activate,start:local.start,
    report(sessionId,refusal){writeLocal(options.globalDb,"relocate-supervisor-refusal",sessionId??"service",refusal);},
    clearRefusal(sessionId){writeLocal(options.globalDb,"relocate-supervisor-refusal",sessionId,undefined);},
  };
  async function relayDestination(target: MachineId, destination?: Awaited<ReturnType<typeof available>>): Promise<V0Result<void>> {
    destination ??= await available(target, false, false, true);
    if (!destination.ok) return destination;
    return destination.value.relayMove === 1 ? { ok: true, value: undefined }
      : refusal("destination-upgrade-required", "The destination box does not support relay moves.", "Upgrade the destination box, then retry relocation.");
  }
  async function preflightRelay(plan: ContextRelocatePlan, target: MachineId): Promise<V0Result<void>> {
    try {
      const source = await available(plan.source.machineId, true, false, true);
      if (!source.ok) return source;
      if (source.value.relayMove !== 1) return refusal("source-upgrade-required", "The source box does not support relay moves.", "Upgrade the source box, then retry relocation.");
      const destination = await available(target, false, false, true);
      if (!destination.ok) return destination;
      const relay = await relayDestination(target, destination);
      if (!relay.ok) return relay;
      const stage = await options.homes.read(plan.source.sessionId) ? "enter" : "initialize";
      const gate = await shared.verifyLedger({ sessionId: plan.source.sessionId, destinationMachine: target }, plan.source, stage);
      if (!gate.ok) return gate;
      const placement = plan.destinationPlacement;
      if (placement.historyMachine !== sourceMachine && destination.value.boxOrigin !== 1 ||
          !destination.value.repoMemoryStartV1 && placement.stores.some(key => repoStartNeeded(options.globalDb, key)))
        return destinationUpgradeRequired(target);
      await joinMissingStores(placement, target, plan.moveId);
      if (plan.compareRows) {
        const pushed = await pushSavedWork(destination.value.peer, placement.stores);
        if (!pushed.ok) return pushed;
      }
      const verifiedHubProject = verifiedHubProjectPath(contextStoreLinks(placement, options).project);
      const targetRequest: MoveTargetRequest = { moveId: `v0-${randomUUID()}` as RelocateId, sessionId: plan.source.sessionId,
        sourceMachine, expectedEpoch: plan.source.epoch + 2, logicalPath: placement.logicalPath!, stores: placement.stores,
        ...(verifiedHubProject && { verifiedHubProject }), ...(plan.compareRows && { requireLinks: true }),
        ...(placement.historyMachine !== sourceMachine && { historyMachine: placement.historyMachine }) };
      const result = await rpc(target, { version: 1, kind: "destination", hubMachineId: options.config.hubMachineId, target: targetRequest });
      if (!result.ok) return result;
      const selected = parsePlacementV1(result.value.placement);
      if (selected.machineId !== target || selected.sessionId !== plan.source.sessionId || selected.nativeOrigin !== null ||
          selected.historyMachine !== placement.historyMachine || !isDeepStrictEqual(selected.stores, placement.stores) ||
          !isDeepStrictEqual(selected.logicalPath, placement.logicalPath)) return refusal("home-conflict", "The final relay destination has a different identity.");
      return { ok: true, value: undefined };
    } catch { return refusal("home-unavailable", "The final relay destination could not be prepared safely."); }
  }
  return {ports,setHome:shared,stop,start,supervisor,preflightRelay,relayDestination,
    async dispose(){/* Per-call local stores and staging handles are already closed. */}};
}
