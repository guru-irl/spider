import { statfsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { openDbReadOnly } from "@spider/db-core";
import { openLinkedStore, readStoreLink, verifyStoreLink } from "@spider/db-core/roam/store-links";
import { assertPlannedStore, assertStoreMayCreate, readUpgrade } from "@spider/db-core/roam/upgrade-state";
import type { Pin } from "@spider/db-core/roam/upgrade-contracts";
import type { MachineId } from "@spider/db-core/roam/types";
import { bootIdChanged, inspectIdLock, localBootId } from "@spider/herdr/sessions/id-lock";
import { boxSessionFile, contextStoreLinks, localContextPlacement } from "./context-placement";
import { inspectBoxOrigin } from "./box-origin";
import { assertBoxDepartureSpace } from "./box-departure";
import { parseMoveStores, previewMoveFolder, previewMoveParent, type MoveStores, type MoveTargetRequest } from "./folder-registry";
import { readManagedHome, sameManagedHome } from "./home";
import { contextWriterBlockers, localWriterBlockers } from "./local-writers";
import { probeLocalProcess } from "./local";
import { MoveRefusal, type LogicalPath } from "./logical-path";
import { assertMovePolicy, readMovePolicy, type MovePolicyV1 } from "./move-policy";
import { previewNativeMoveSource } from "./ordinary-source";
import { refusal } from "./remote";
import type { PlacementV1, RelocateAdapterOptions, SessionId, SettledHome, V0RefusalCode, V0Result } from "./types";

type ReadOptions = Pick<RelocateAdapterOptions, "root" | "config" | "globalDb" | "limits">;
export type SourcePreview = { cwd: string; logicalPath: LogicalPath; stores: MoveStores | null;
  verifiedHubProject?: LogicalPath; placement?: PlacementV1; sourceState: "running" | "not-running" | "unknown"; writers: readonly string[];
  departureSpace: "ok" | "low" };
export type DestinationPreviewRequest = { target: MoveTargetRequest; pins: readonly Pick<Pin, "key" | "instance" | "stream">[];
  unjoined: readonly MoveStores[number][] };
export type ReadOnlyAgentRequest =
  | { version: 1; kind: "check-source"; hubMachineId: MachineId; sessionId: SessionId; home: SettledHome | null }
  | { version: 1; kind: "check-policy"; hubMachineId: MachineId; sessionId: SessionId; logicalPath: LogicalPath }
  | { version: 1; kind: "check-origin"; hubMachineId: MachineId; sessionId: SessionId; boxFoldersV1?: 1 }
  | ({ version: 1; kind: "check-destination"; hubMachineId: MachineId } & DestinationPreviewRequest);

export async function handleReadOnlyAgent(request: ReadOnlyAgentRequest, options: ReadOptions): Promise<V0Result<unknown>> {
  if (options.config.role !== "box" || !options.config.enabled || request.hubMachineId !== options.config.hubMachineId)
    return refusal("invalid-arguments", "Only the enrolled hub can check this enabled box.");
  try {
    const meta = options.globalDb.prepare("SELECT machine_id,store_key FROM roam_meta WHERE id=1").get() as
      { machine_id: string; store_key: string | null } | undefined;
    if (!meta || meta.machine_id !== options.config.machineId || meta.store_key !== null && meta.store_key !== "global")
      return refusal("home-unavailable", "The box's local catalog has a different identity.", "Run spider roam doctor on the box, then retry --check.");
  } catch { return refusal("home-unavailable", "The box's local catalog could not be verified."); }
  if (request.kind === "check-source") {
    const result = await inspectCheckSource(request.sessionId, request.home, options);
    return result.ok ? { ok: true, value: { version: 1, source: result.value } } : result;
  }
  if (request.kind === "check-origin") {
    try {
      const candidate = await inspectBoxOrigin(request.sessionId, options);
      if (!candidate) return { ok: true, value: { version: 1, candidate: null } };
      if (candidate.birth && request.boxFoldersV1 !== 1)
        return refusal("home-unavailable", "Update Spider on the Mac, then retry this move.");
      const placement = candidate.placement;
      return { ok: true, value: { version: 1, candidate, source: { cwd: placement.cwd, logicalPath: placement.logicalPath,
        stores: placement.stores, sourceState: await sourceState(options.root, request.sessionId), departureSpace: departureSpace(options),
        writers: await contextWriterBlockers(placement, options) } } };
    } catch (error) { return checkRefusal(error, "The box-born session could not be inspected safely."); }
  }
  if (request.kind === "check-policy") {
    try {
      boxSessionFile(request.sessionId, options);
      const home = homedir(), { policy } = readMovePolicy(options.root, home);
      const parent = await previewMoveParent({ root: options.root, box: options.config.machineId, home, policy, logicalPath: request.logicalPath });
      return { ok: true, value: { version: 1, parent, policy: spaceEvidence(policy, parent) } };
    } catch (error) { return checkRefusal(error, "The destination policy or parent could not be inspected safely."); }
  }
  const result = await inspectCheckDestination(request, options);
  return result.ok ? { ok: true, value: { version: 1, ...result.value } } : result;
}

function spaceEvidence(policy: MovePolicyV1, target: string): { freeBytes: string; floorBytes: number } {
  assertMovePolicy(policy, 0n, target);
  try {
    const fs = statfsSync(target, { bigint: true }), free = fs.bavail * fs.bsize;
    if (free < BigInt(policy.freeBytesFloor)) throw new Error("low space");
    return { freeBytes: String(free), floorBytes: policy.freeBytesFloor };
  } catch { throw new MoveRefusal("destination-space-low", "The destination has insufficient or unknown free space."); }
}

function departureSpace(options: ReadOptions): SourcePreview["departureSpace"] {
  if (options.config.role !== "box") return "ok";
  try { assertBoxDepartureSpace(options.root); return "ok"; } catch { return "low"; }
}

function checkRefusal(error: unknown, fallback: string): V0Result<never> {
  return error instanceof MoveRefusal ? refusal(error.code as V0RefusalCode, error.message)
    : refusal("home-unavailable", fallback, "Run spider roam doctor on the affected machine, then retry --check.");
}

/** Read only: absence of a lock is not by itself proof that no Pi is running. */
async function sourceState(root: string, id: SessionId): Promise<SourcePreview["sourceState"]> {
  const owner = await inspectIdLock(join(root, "herdr"), id);
  if (!owner || owner.pendingOperationId) return "unknown";
  const boot = await localBootId();
  if (!boot || !owner.bootId || bootIdChanged(owner.bootId, boot)) return "unknown";
  const process = await probeLocalProcess(owner.identity.pid);
  if (process.kind === "absent") return "not-running";
  return process.kind === "live" && process.pi && process.startIdentity === owner.identity.startIdentity ? "running" : "unknown";
}

export async function inspectCheckSource(id: SessionId, home: SettledHome | null, options: ReadOptions): Promise<V0Result<SourcePreview>> {
  try {
    if (home && (home.sessionId !== id || home.machineId !== options.config.machineId))
      return refusal("home-conflict", "The source no longer matches the checked home.");
    const observed = readManagedHome(options.globalDb, id);
    if (observed && home && observed.epoch >= home.epoch && !sameManagedHome(observed, home))
      return refusal("home-conflict", "The source has a newer or different home.", "Check spider roam status, then retry.");
    const placement = localContextPlacement(id, options);
    if (placement) {
      if (!placement.logicalPath) return refusal("legacy-record-unconverted", "The source has no verified logical folder.");
      contextStoreLinks(placement, options);
      return { ok: true, value: { cwd: placement.cwd, logicalPath: placement.logicalPath, stores: placement.stores, placement,
        sourceState: await sourceState(options.root, id), departureSpace: departureSpace(options),
        writers: await contextWriterBlockers(placement, options) } };
    }
    const native = await previewNativeMoveSource(id, options);
    if (!native.ok) return native;
    const { project, logicalPath, verifiedHubProject } = native.value;
    const stores = project.storeKeys ? parseMoveStores([project.storeKeys.worktree, project.storeKeys.repo]) : null;
    return { ok: true, value: { cwd: native.value.origin.folder.path, logicalPath, stores,
      ...(verifiedHubProject && { verifiedHubProject }), sourceState: await sourceState(options.root, id), departureSpace: departureSpace(options),
      writers: await localWriterBlockers(id, project.worktreeRoot, stores ?? [], options) } };
  } catch (error) { return checkRefusal(error, "The source or its writers could not be inspected safely."); }
}

/** Use the real selection and local store admission checks, without a claim or join. */
export async function inspectCheckDestination(request: DestinationPreviewRequest, options: ReadOptions): Promise<V0Result<{
  folder: string; policy: { freeBytes: string; floorBytes: number }; stores: { linked: number; new: number } }>> {
  try {
    if (options.config.role !== "box" || !options.config.enabled || request.target.sourceMachine !== options.config.hubMachineId)
      return refusal("destination-not-provisioned", "The destination is not an enabled box for this hub.");
    boxSessionFile(request.target.sessionId, options);
    const { policy } = readMovePolicy(options.root, homedir());
    const folder = await previewMoveFolder({ root: options.root, box: options.config.machineId, home: homedir(), request: request.target, policy });
    let linked = 0;
    for (const key of request.target.stores) {
      const pin = request.pins.find(item => item.key === key);
      const link = readStoreLink(options.globalDb, key);
      if (!link) {
        if (pin) throw new MoveRefusal("store-link-conflict", `The planned destination store ${key} is missing.`);
        assertStoreMayCreate(options.globalDb, key, { hubSaysUnplanned: true });
        continue;
      }
      if (request.unjoined.includes(key)) throw new MoveRefusal("store-link-conflict", `The destination has ${key}, but the hub has no matching store join.`);
      if (link.storage !== "private") throw new MoveRefusal("store-link-conflict", `The destination store ${key} has a different locator.`);
      verifyStoreLink(options.globalDb, key);
      linked++;
      const db = openLinkedStore(options.globalDb, link, openDbReadOnly);
      try {
        assertPlannedStore(options.globalDb, key, db);
        if (pin && (readUpgrade(db).instance !== pin.instance || link.streamId !== pin.stream))
          throw new MoveRefusal("store-link-conflict", `The destination store ${key} has a different identity.`);
      } finally { db.close(); }
    }
    return { ok: true, value: { folder, policy: spaceEvidence(policy, dirname(folder)),
      stores: { linked, new: request.target.stores.length - linked } } };
  } catch (error) {
    if (error instanceof MoveRefusal) return checkRefusal(error, "");
    return refusal("store-link-conflict", "The destination store or folder identity could not be verified.",
      "Run spider roam doctor on the destination and resolve the conflicting or unverified store, then retry --check.");
  }
}
