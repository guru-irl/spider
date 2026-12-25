import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { resolveProjectReadOnlyIn } from "@spider/db-core";
import { readLocal } from "@spider/db-core/roam/local-state";
import { readPlan } from "@spider/db-core/roam/upgrade-state";
import type { MachineId } from "@spider/db-core/roam/types";
import { isMachineId } from "../machine-id";
import { dispatchPeers } from "../peer-policy";
import { resolveParticipantPi } from "../launcher";
import { callV0, refusal } from "./remote";
import { inspectCheckSource, type SourcePreview } from "./check-local";
import { parseMoveStores, verifyNativeReturn, type MoveTargetRequest } from "./folder-registry";
import { parseNativeOrigin, object } from "./journal";
import { nativeOriginRecord } from "./local-records";
import { parseLogicalPath } from "./logical-path";
import { verifiedHubProjectPath } from "./ordinary-source";
import type { RelocateAdapterOptions, RelocateCheckResult, RelocateId, SessionId, SettledHome, V0Result } from "./types";

/** Probe only identity and capabilities; never prepare a destination or join a store. */
export async function checkParticipants(options: RelocateAdapterOptions, source: MachineId | null, target: MachineId): Promise<V0Result<void>> {
  async function probe(machineId: MachineId, isSource: boolean): Promise<V0Result<{ relay: boolean }>> {
    if (machineId === options.config.machineId) return resolveParticipantPi() ? { ok: true, value: { relay: true } }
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
      if (value.machineId !== machineId || value.checkReadOnly !== 1 || value.checkDetails !== 1 || value.contextOnlyMove !== 1 ||
          value.spider !== true || value.pi !== true || typeof value.enabled !== "boolean")
        return refusal(isSource ? "source-upgrade-required" : "destination-upgrade-required",
          `The ${label} box cannot prove support for a read-only check.`, `Update the ${label} box, then retry --check.`);
      if (!value.enabled) return refusal("replication-disabled", `Roaming is disabled on the ${label} box.`,
        `Enable roaming on the ${label} box, then retry --check.`);
      return { ok: true, value: { relay: value.relayMove === 1 } };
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
  return { ok: true, value: undefined };
}

function parseSourcePreview(value: unknown): SourcePreview {
  const row = object(value);
  if (typeof row.cwd !== "string" || !isAbsolute(row.cwd) || row.cwd.length > 4096 ||
      !["running", "not-running", "unknown"].includes(row.sourceState as string) ||
      !Array.isArray(row.writers) || row.writers.length > 1000 || row.writers.some(item => typeof item !== "string" || item.length > 1024))
    throw new Error("Invalid source check reply");
  return { cwd: row.cwd, logicalPath: parseLogicalPath(row.logicalPath), stores: row.stores === null ? null : parseMoveStores(row.stores),
    ...(row.verifiedHubProject === undefined ? {} : { verifiedHubProject: parseLogicalPath(row.verifiedHubProject) }),
    sourceState: row.sourceState as SourcePreview["sourceState"], writers: row.writers as string[] };
}

/** A check never calls source/destination preparation or initializes a home. */
export async function inspectRelocation(options: RelocateAdapterOptions, id: SessionId, home: SettledHome | null,
  target: MachineId): Promise<V0Result<RelocateCheckResult>> {
  try {
    let source = home?.machineId;
    if (!source) {
      const legacy = options.globalDb.prepare("SELECT machine_id,move_id FROM session_homes WHERE session_id=?").get(id) as { machine_id: unknown; move_id: unknown } | undefined;
      if (legacy?.move_id != null) return refusal("home-conflict", "The legacy home has a recorded move.", "Run spider roam doctor before retrying.");
      const location = options.globalDb.prepare("SELECT home_json FROM roam_locations WHERE session_id=?").get(id) as { home_json: string | null } | undefined;
      const known = legacy?.machine_id ?? (location?.home_json ? object(JSON.parse(location.home_json)).machineId : undefined);
      if (known !== undefined && !isMachineId(known)) return refusal("home-conflict", "The source has no verified home owner.");
      source = known ?? options.config.machineId;
    }
    const participants = await checkParticipants(options, source, target);
    if (!participants.ok) return participants;
    async function peer(machine: MachineId) {
      const configured = dispatchPeers(options.config).find(item => item.machineId === machine);
      if (!configured) throw new Error("Peer not configured");
      const handle = await options.transport.resolve(configured, { timeoutMs: options.limits.controlMs });
      if (handle.machineId !== machine) throw new Error("Peer identity changed");
      return handle;
    }
    let sourceResult: V0Result<SourcePreview>;
    if (source === options.config.machineId) sourceResult = await inspectCheckSource(id, home, options);
    else {
      const reply = await callV0(options.transport, await peer(source), { version: 1, kind: "check-source",
        hubMachineId: options.config.hubMachineId, sessionId: id, home },
        { controlMs: options.limits.controlMs, replyBytes: options.limits.replyBytes });
      sourceResult = reply.ok ? { ok: true, value: parseSourcePreview(reply.value.source) } : reply;
    }
    if (!sourceResult.ok) return sourceResult;
    const detail = sourceResult.value;
    const unchecked = ["Store joins, synchronization, transfer size, install lock, Stop and Start."];
    const common = { sessionId: id, sourceMachine: source, destinationMachine: target,
      sourceState: detail.sourceState, writers: detail.writers, checked: ["Source and destination capabilities and source writers."], notChecked: unchecked };
    if (target === source) return { ok: true, value: { ...common, folder: detail.cwd } };
    const native = readLocal<unknown>(options.globalDb, nativeOriginRecord, id);
    if (target === options.config.hubMachineId) {
      if (native === undefined) return refusal("return-folder-missing", "The original Mac folder has no saved return proof.", "Restore the original folder proof, then retry --check.");
      return { ok: true, value: { ...common, folder: verifyNativeReturn(parseNativeOrigin(native)).path } };
    }
    if (!detail.stores) {
      const policy = await callV0(options.transport, await peer(target), { version: 1, kind: "check-policy",
        hubMachineId: options.config.hubMachineId, sessionId: id, logicalPath: detail.logicalPath },
        { controlMs: options.limits.controlMs, replyBytes: options.limits.replyBytes });
      if (!policy.ok) return policy;
      if (typeof policy.value.parent !== "string" || !isAbsolute(policy.value.parent)) throw new Error("Invalid checked parent");
      return { ok: true, value: { ...common, folder: null,
        checked: [...common.checked, "Approved destination policy and current parent space."],
        notChecked: [...unchecked, "The first move will assign store identities, so its folder cannot yet be predicted."] } };
    }
    let verifiedHubProject = detail.verifiedHubProject;
    if (source !== options.config.hubMachineId) {
      if (native === undefined) return refusal("source-binding-unproved", "The hub has no original project proof for folder policy.");
      const origin = parseNativeOrigin(native);
      verifiedHubProject = verifiedHubProjectPath(resolveProjectReadOnlyIn(options.globalDb, origin.folder.path, id));
    }
    const targetRequest: MoveTargetRequest = { moveId: `v0-${randomUUID()}` as RelocateId, sessionId: id,
      sourceMachine: options.config.hubMachineId, expectedEpoch: (home?.epoch ?? 1) + (source === options.config.hubMachineId ? 0 : 2),
      logicalPath: detail.logicalPath, stores: detail.stores, ...(verifiedHubProject && { verifiedHubProject }) };
    const hasPlan = options.globalDb.prepare("SELECT 1 FROM roam_ledger_upgrade WHERE k='[\"plan\"]'").get();
    const pins = hasPlan ? readPlan(options.globalDb).holders.filter(pin => pin.machine === target && detail.stores!.includes(pin.key as never))
      .map(({ key, instance, stream }) => ({ key, instance, stream })) : [];
    const reply = await callV0(options.transport, await peer(target), { version: 1, kind: "check-destination",
      hubMachineId: options.config.hubMachineId, target: targetRequest, pins },
      { controlMs: options.limits.controlMs, replyBytes: options.limits.replyBytes });
    if (!reply.ok) return reply;
    if (typeof reply.value.folder !== "string" || !isAbsolute(reply.value.folder) || reply.value.folder.length > 4096)
      throw new Error("Invalid destination check reply");
    return { ok: true, value: { ...common, folder: reply.value.folder,
      checked: [...common.checked, "Approved destination policy, current space, folder selection and local store identities."] } };
  } catch { return refusal("home-unavailable", "The source or destination could not be inspected safely.", "Run spider roam doctor on the affected machine, then retry --check."); }
}
