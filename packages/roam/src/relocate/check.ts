import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readLocal } from "@spider/db-core/roam/local-state";
import { readPlan } from "@spider/db-core/roam/upgrade-state";
import { readStoreLink } from "@spider/db-core/roam/store-links";
import { isJoinedPair } from "../unplanned-join";
import type { MachineId } from "@spider/db-core/roam/types";
import { isMachineId } from "../machine-id";
import { dispatchPeers } from "../peer-policy";
import { resolveParticipantPi } from "../launcher";
import { refusal } from "./remote";
import { callV0 } from "./peer-call";
import { inspectCheckSource, type SourcePreview } from "./check-local";
import { assertHubOriginFree, hubBoxOrigin, parseBoxOrigin, previewBoxOriginLanding, sameOrigin, type BoxOrigin } from "./box-origin";
import { assertBoxLandingAvailable, planBoxLanding } from "./box-landing";
import { parseMoveStores, type MoveTargetRequest } from "./folder-registry";
import { parsePlacementV1, object } from "./journal";
import { contextStoreLinks, nativeReturnPlacement } from "./context-placement";
import { MoveRefusal, nativeLogicalPath, parseLogicalPath } from "./logical-path";
import { verifiedHubProjectPath } from "./ordinary-source";
import type { RelocateAdapterOptions, RelocateCheckResult, RelocateId, SessionId, SettledHome, V0RefusalCode, V0Result } from "./types";

/** Probe only identity and capabilities; never prepare a destination or join a store. */
export async function checkParticipants(options: RelocateAdapterOptions, source: MachineId | null, target: MachineId,
  requireBoxFolders = false): Promise<V0Result<{ destination: { relay: boolean; boxFolders: boolean }; source: { relay: boolean; boxFolders: boolean } | null }>> {
  async function probe(machineId: MachineId, isSource: boolean): Promise<V0Result<{ relay: boolean; boxFolders: boolean }>> {
    if (machineId === options.config.machineId) return resolveParticipantPi() ? { ok: true, value: { relay: true, boxFolders: true } }
      : refusal("destination-not-provisioned", "The local pi executable is unavailable.");
    const label = isSource ? "source" : "destination";
    try {
      const configured = dispatchPeers(options.config).find(peer => peer.machineId === machineId);
      if (!configured) throw new Error("Peer not configured");
      const peer = await options.transport.resolve(configured, { timeoutMs: options.limits.controlMs });
      if (peer.machineId !== machineId) throw new Error("Peer identity changed");
      const reply = await callV0(options.transport, peer, { version: 1, kind: "check-hello" },
        { controlMs: options.limits.controlMs, replyBytes: options.limits.replyBytes });
      if (!reply.ok) {
        if (reply.refusal.code !== "invalid-arguments") return reply;
        return refusal(isSource ? "source-upgrade-required" : "destination-upgrade-required",
          `The ${label} box does not support read-only relocation checks.`, `Update the ${label} box, then retry --check.`);
      }
      const value = reply.value;
      if (value.machineId !== machineId || value.checkReadOnly !== 1 || value.checkDetails !== 3 || value.contextOnlyMove !== 1 ||
          value.sessionFilterV1 !== 1 || value.boxOrigin !== 1 || value.spider !== true || value.pi !== true || typeof value.enabled !== "boolean")
        return refusal(isSource ? "source-upgrade-required" : "destination-upgrade-required",
          `The ${label} box cannot prove support for a read-only check.`, `Update the ${label} box, then retry --check.`);
      if (!value.enabled) return refusal("replication-disabled", `Roaming is disabled on the ${label} box.`,
        `Enable roaming on the ${label} box, then retry --check.`);
      if (requireBoxFolders && value.boxFoldersV1 !== 1)
        return refusal(isSource ? "source-upgrade-required" : "destination-upgrade-required",
          `The ${label} box has to be updated before moving a new folder.`, `Update the ${label} box, then retry --check.`);
      return { ok: true, value: { relay: value.relayMove === 1, boxFolders: value.boxFoldersV1 === 1 } };
    } catch { return refusal(isSource ? "source-unreachable" : "destination-unreachable", `The ${label} box is unreachable.`); }
  }
  const destination = await probe(target, false);
  if (!destination.ok) return destination;
  const origin = source ? await probe(source, true) : null;
  if (origin && !origin.ok) return origin;
  if (source && source !== target && source !== options.config.hubMachineId && target !== options.config.hubMachineId) {
    if (origin?.ok && !origin.value.relay)
      return refusal("source-upgrade-required", "The source box does not support relay moves.", "Upgrade the source box, then retry relocation.");
    if (!destination.value.relay)
      return refusal("destination-upgrade-required", "The destination box does not support relay moves.", "Upgrade the destination box, then retry relocation.");
  }
  return { ok: true, value: { destination: destination.value, source: origin?.ok ? origin.value : null } };
}

function parseSourcePreview(value: unknown): SourcePreview {
  const row = object(value);
  if (typeof row.cwd !== "string" || !isAbsolute(row.cwd) || row.cwd.length > 4096 ||
      !["running", "not-running", "unknown"].includes(row.sourceState as string) || !["ok", "low"].includes(row.departureSpace as string) ||
      !Array.isArray(row.writers) || row.writers.length > 1000 || row.writers.some(item => typeof item !== "string" || item.length > 1024))
    throw new Error("Invalid source check reply");
  const logicalPath = parseLogicalPath(row.logicalPath), stores = row.stores === null ? null : parseMoveStores(row.stores);
  const placement = row.placement === undefined ? undefined : parsePlacementV1(row.placement);
  if (placement && (placement.cwd !== row.cwd || !isDeepStrictEqual(placement.logicalPath, logicalPath) ||
      !isDeepStrictEqual(placement.stores, stores))) throw new Error("Inconsistent source placement");
  return { cwd: row.cwd, logicalPath, stores, ...(placement && { placement }),
    ...(row.verifiedHubProject === undefined ? {} : { verifiedHubProject: parseLogicalPath(row.verifiedHubProject) }),
    sourceState: row.sourceState as SourcePreview["sourceState"], departureSpace: row.departureSpace as SourcePreview["departureSpace"],
    writers: row.writers as string[] };
}

function parsePolicyEvidence(value: unknown): NonNullable<RelocateCheckResult["policy"]> {
  const row = object(value);
  if (typeof row.freeBytes !== "string" || !/^(0|[1-9][0-9]*)$/.test(row.freeBytes) || row.freeBytes.length > 32 ||
      typeof row.floorBytes !== "number" || !Number.isSafeInteger(row.floorBytes) || row.floorBytes < 0 ||
      BigInt(row.freeBytes) < BigInt(row.floorBytes)) throw new Error("Invalid policy evidence");
  return { freeBytes: row.freeBytes, floorBytes: row.floorBytes };
}

/** A check never calls source/destination preparation or initializes a home. */
export async function inspectRelocation(options: RelocateAdapterOptions, id: SessionId, home: SettledHome | null,
  target: MachineId): Promise<V0Result<RelocateCheckResult>> {
  try {
    async function peer(machine: MachineId) {
      const configured = dispatchPeers(options.config).find(item => item.machineId === machine);
      if (!configured) throw new Error("Peer not configured");
      const handle = await options.transport.resolve(configured, { timeoutMs: options.limits.controlMs });
      if (handle.machineId !== machine) throw new Error("Peer identity changed");
      return handle;
    }
    let source = home?.machineId, born: BoxOrigin | undefined, preview: SourcePreview | undefined;
    if (!source) {
      const legacy = options.globalDb.prepare("SELECT machine_id,move_id FROM session_homes WHERE session_id=?").get(id) as { machine_id: unknown; move_id: unknown } | undefined;
      if (legacy?.move_id != null) return refusal("home-conflict", "The legacy home has a recorded move.", "Run spider roam doctor before retrying.");
      const location = options.globalDb.prepare("SELECT home_json FROM roam_locations WHERE session_id=?").get(id) as { home_json: string | null } | undefined;
      const known = legacy?.machine_id ?? (location?.home_json ? object(JSON.parse(location.home_json)).machineId : undefined);
      if (known !== undefined && !isMachineId(known)) return refusal("home-conflict", "The source has no verified home owner.");
      source = known;
      if (!source) {
        const saved = hubBoxOrigin(options, id);
        const native = saved ? undefined : await inspectCheckSource(id, null, options);
        if (native?.ok) { source = options.config.machineId; preview = native.value; }
        else if (native && native.refusal.code !== "session-not-found") return native;
        else {
          try { await assertHubOriginFree(options, id); }
          catch { return refusal("session-busy", "The session ID is occupied or cannot be checked on the Mac.", "Close the Mac owner, then retry --check."); }
          const found: { candidate: BoxOrigin; detail: SourcePreview }[] = [];
          for (const configured of dispatchPeers(options.config)) {
            const supported = await checkParticipants(options, null, configured.machineId);
            if (!supported.ok) return supported;
            const result = await callV0(options.transport, await peer(configured.machineId), { version: 1, kind: "check-origin",
              hubMachineId: options.config.hubMachineId, sessionId: id, ...(supported.value.destination.boxFolders && { boxFoldersV1: 1 }) },
              { controlMs: options.limits.controlMs, replyBytes: options.limits.replyBytes });
            if (!result.ok) return result;
            if (result.value.candidate !== null) {
              const candidate = parseBoxOrigin(result.value.candidate, id, configured.machineId), detail = parseSourcePreview(result.value.source);
              if (candidate.birth && !supported.value.destination.boxFolders)
                return refusal("source-upgrade-required", "The source box has to be updated before moving a new folder.");
              if (candidate.placement.cwd !== detail.cwd || !isDeepStrictEqual(candidate.placement.logicalPath, detail.logicalPath) ||
                  !isDeepStrictEqual(candidate.placement.stores, detail.stores)) throw new Error("Inconsistent box-origin preview");
              found.push({ candidate, detail });
            }
          }
          if (!found.length) return refusal("session-not-found", "No box claimed the session.", "Check the session ID and its machine, then retry.");
          if (found.length !== 1) return refusal("ambiguous-session", "More than one box claimed the session.", "Resolve the duplicate session before retrying.");
          born = found[0].candidate; preview = found[0].detail; source = born.placement.machineId;
          if (saved && !sameOrigin(saved, born)) return refusal("home-conflict", "The saved box origin changed.", "Run spider roam doctor before retrying.");
          if (born.stopped) return refusal("home-unavailable", "This box-born session is stopped.", "Start it on the box, then retry the move.");
        }
      }
    }
    const participants = await checkParticipants(options, source, target, !!born?.birth);
    if (!participants.ok) return participants;
    let sourceResult: V0Result<SourcePreview>;
    if (preview) sourceResult = { ok: true, value: preview };
    else if (source === options.config.machineId) sourceResult = await inspectCheckSource(id, home, options);
    else {
      const reply = await callV0(options.transport, await peer(source), { version: 1, kind: "check-source",
        hubMachineId: options.config.hubMachineId, sessionId: id, home },
        { controlMs: options.limits.controlMs, replyBytes: options.limits.replyBytes });
      sourceResult = reply.ok ? { ok: true, value: parseSourcePreview(reply.value.source) } : reply;
    }
    if (!sourceResult.ok) return sourceResult;
    const detail = sourceResult.value;
    if (detail.placement && (detail.placement.sessionId !== id || detail.placement.machineId !== source))
      throw new Error("Source placement identity changed");
    if (source !== target && detail.departureSpace === "low") return refusal("source-space-low",
      "The source box has insufficient or unknown free space.", "Free at least 2 GiB on its roaming filesystem, then retry --check.");
    const unchecked = ["Registered store contents, ledger proofs, store joins, synchronization, transfer size, install lock, Stop and Start."];
    const common = { sessionId: id, sourceMachine: source, destinationMachine: target,
      sourceState: detail.sourceState, writers: detail.writers, checked: ["Source and destination capabilities and source writers."], notChecked: unchecked };
    if (target === source) return { ok: true, value: { ...common, folder: detail.cwd } };
    const hubFolder = born && previewBoxOriginLanding(born, options);
    if (born?.birth) assertBoxLandingAvailable(born, options, false);
    if (hubFolder) common.checked.push(born?.birth ? "Proposed hub landing and session directory." : "Linked hub landing and session directory.");
    if (hubFolder && target === options.config.hubMachineId) return { ok: true, value: { ...common, folder: hubFolder } };
    const landing = born && hubFolder ? { ...born.placement, machineId: options.config.hubMachineId, cwd: hubFolder,
      logicalPath: born.birth ? parseLogicalPath(relative(homedir(), hubFolder).split(sep)) : nativeLogicalPath(hubFolder, homedir()) }
      : source === options.config.hubMachineId ? detail.placement : detail.placement && nativeReturnPlacement(detail.placement, options);
    if (source !== options.config.hubMachineId && !landing)
      return refusal("source-binding-unproved", "The source placement is missing, so the hub landing cannot be checked.");
    if (target === options.config.hubMachineId) {
      if (!landing) return refusal("return-folder-missing", "The original Mac placement has no saved return proof.", "Restore the original folder proof, then retry --check.");
      return { ok: true, value: { ...common, folder: landing.cwd,
        checked: [...common.checked, "Original hub folder and linked stores."] } };
    }
    if (!detail.stores) {
      const policy = await callV0(options.transport, await peer(target), { version: 1, kind: "check-policy",
        hubMachineId: options.config.hubMachineId, sessionId: id, logicalPath: detail.logicalPath },
        { controlMs: options.limits.controlMs, replyBytes: options.limits.replyBytes });
      if (!policy.ok) return policy;
      if (typeof policy.value.parent !== "string" || !isAbsolute(policy.value.parent)) throw new Error("Invalid checked parent");
      return { ok: true, value: { ...common, folder: null, policy: parsePolicyEvidence(policy.value.policy),
        checked: [...common.checked, "Approved destination policy and current parent space."],
        notChecked: [...unchecked, "The first move will assign store identities, so its folder cannot yet be predicted."] } };
    }
    const verifiedHubProject = born?.birth ? parseLogicalPath(relative(homedir(), planBoxLanding(born, options).root).split(sep))
      : landing ? verifiedHubProjectPath(contextStoreLinks(landing, options).project) : detail.verifiedHubProject;
    const targetRequest: MoveTargetRequest = { moveId: `v0-${randomUUID()}` as RelocateId, sessionId: id,
      sourceMachine: options.config.hubMachineId, expectedEpoch: (home?.epoch ?? 1) + (source === options.config.hubMachineId ? 0 : 2),
      // The hub sends the folder it lands in, which can have another name than the box's own.
      logicalPath: born && landing?.logicalPath || detail.logicalPath, stores: detail.stores, ...(verifiedHubProject && { verifiedHubProject }) };
    const hasPlan = options.globalDb.prepare("SELECT 1 FROM roam_ledger_upgrade WHERE k='[\"plan\"]'").get();
    const pins = hasPlan ? readPlan(options.globalDb).holders.filter(pin => pin.machine === target && detail.stores!.includes(pin.key as never))
      .map(({ key, instance, stream }) => ({ key, instance, stream })) : [];
    const unjoined = hasPlan ? detail.stores.filter(key => {
      if (pins.some(pin => pin.key === key)) return false;
      const link = readStoreLink(options.globalDb, key);
      return !link || !isJoinedPair(options.globalDb, target, key, link.streamId)
        ? readLocal(options.globalDb, "unplanned-join-operation", JSON.stringify([target, key])) === undefined : false;
    }) : [];
    const reply = await callV0(options.transport, await peer(target), { version: 1, kind: "check-destination",
      hubMachineId: options.config.hubMachineId, target: targetRequest, pins, unjoined },
      { controlMs: options.limits.controlMs, replyBytes: options.limits.replyBytes });
    if (!reply.ok) return reply;
    if (typeof reply.value.folder !== "string" || !isAbsolute(reply.value.folder) || reply.value.folder.length > 4096)
      throw new Error("Invalid destination check reply");
    const stores = object(reply.value.stores);
    if (!Number.isInteger(stores.linked) || !Number.isInteger(stores.new) ||
        (stores.linked as number) < 0 || (stores.new as number) < 0 || (stores.linked as number) + (stores.new as number) !== 2)
      throw new Error("Invalid store evidence");
    return { ok: true, value: { ...common, folder: reply.value.folder, policy: parsePolicyEvidence(reply.value.policy),
      stores: { linked: stores.linked as number, new: stores.new as number },
      checked: [...common.checked, "Approved destination policy, current space, folder selection and local store identities."] } };
  } catch (error) {
    if (error instanceof MoveRefusal) return refusal(error.code as V0RefusalCode, error.message, "Run spider roam doctor on the affected machine, then retry --check.");
    return refusal("home-unavailable", "The source or destination could not be inspected safely.", "Run spider roam doctor on the affected machine, then retry --check.");
  }
}
