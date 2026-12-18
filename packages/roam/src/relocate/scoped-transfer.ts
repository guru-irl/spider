import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getBinding, paths, repoRoot, type Db } from "@spider/db-core";
import { applyScopedExchange, assertScopedReadBack, MappingFenceError, type ScopedAdmission } from "@spider/db-core/roam/apply";
import { isRoamUuid } from "@spider/db-core/roam/codec";
import { exportScopedExchange } from "@spider/db-core/roam/export";
import { openRoamPathReadOnly } from "@spider/db-core/roam/reads";
import { ScopedBoundsError, scopedByteLimit, validateScopedFrame, type ValidatedScopedExchange } from "@spider/db-core/roam/scoped-codec";
import { canonicalScopedJson, readScopedStoreIdentity } from "@spider/db-core/roam/scoped-prefix";
import { readScopedReceipt, type ScopedReceipt } from "@spider/db-core/roam/scoped-receipts";
import type { ScopedCursor, ScopedFrame, ScopedHome, ScopedIntent, ScopedPhase, ScopedPresentReceiver, ScopedRole, ScopedStream } from "@spider/db-core/roam/scoped-types";
import type { ExportPolicy, MachineId, ReplicaEffects, ReplicationHome, StoreKey } from "@spider/db-core/roam/types";
import type { ScopedRelocatePorts } from "./adapters";
import { parseLegacyPlan } from "./journal";
import type { LegacyRelocatePlan as RelocatePlan, LegacySessionPlacement as SessionPlacement } from "./types";

export type ScopedTransferRequest = {
  plan: RelocatePlan; phase: ScopedPhase; expectedHome: ScopedHome;
  cursors: readonly ScopedCursor[]; maxBytes: number;
};
export type PreparedScopedTransfer = { frames: readonly ScopedFrame[] };
export type ScopedTransferResult<T> =
  | { kind: "verified"; value: T }
  | { kind: "full-sync-required"; reason: "bounds" | "proof" | "mapping" | "memory-binding" }
  | { kind: "uncertain"; reason: "apply" | "read-back" };
export interface ScopedStoreAccess {
  sender: ScopedStream;
  openSender(): { db: Db; policy: ExportPolicy; close(): void };
  /** Open the admitted mapping only. On first authorized absence, reserve an
   * empty store and persist its actual instance before any scoped row write. */
  openReceiver(): { db: Db; receiver: ScopedPresentReceiver; effects: ReplicaEffects; sessionHome(id: string): ReplicationHome; assertCurrent(): void; close(): void };
  /** Inspect is read-only and checks the exact cursor, mapping or incoming
   * plan, and compatible home. Preparation of final rows also proves source
   * exit and frozen membership. Write and read-back re-prove the phase home. */
  assertReady(stage: "inspect" | "write" | "read-back"): void;
}

type FullSync = Extract<ScopedTransferResult<never>, { kind: "full-sync-required" }>;
class ScopedPreflightError extends Error {
  constructor(readonly reason: FullSync["reason"], cause: unknown) { super(`Scoped transfer needs full sync: ${reason}`, { cause }); }
}

function fullSync(error: unknown): FullSync {
  return { kind: "full-sync-required", reason: error instanceof ScopedBoundsError ? "bounds"
    : error instanceof ScopedPreflightError ? error.reason : error instanceof MappingFenceError ? "mapping" : "proof" };
}
function digest(value: unknown): string { return createHash("sha256").update(canonicalScopedJson(value)).digest("hex"); }

/** Resolve exactly the store the host's first memory snapshot will read. */
export function assertScopedMemoryStores(globalDb: Db, placement: SessionPlacement,
  expected: { global: ScopedPresentReceiver; repo: ScopedPresentReceiver }): void {
  const read = () => {
    if (expected.global.store.storeKey !== "global" || expected.repo.store.storeKey !== `repo:${placement.repoKey}` ||
      expected.global.store.machineId !== placement.machineId || expected.repo.store.machineId !== placement.machineId ||
      !isDeepStrictEqual(readScopedStoreIdentity(globalDb), expected.global)) throw new Error("Unproved global memory store");
    const target = getBinding(globalDb, placement.sessionId) ?? placement.cwd;
    if (!statSync(target).isDirectory()) throw new Error("Unproved memory checkout");
    const repo = openRoamPathReadOnly(join(repoRoot(target) ?? paths.projectRoot(target), "repo.db"));
    if (!repo) throw new Error("Bound repo memory store is not available");
    try {
      if (!isDeepStrictEqual(readScopedStoreIdentity(repo), expected.repo)) throw new Error("Bound repo memory store changed");
    } finally { repo.close(); }
  };
  if (globalDb.raw.inTransaction) read();
  else globalDb.raw.transaction(read)();
}

function checkMemory(request: ScopedTransferRequest, ports: ScopedRelocatePorts): void {
  if (request.phase !== "push-destination") return;
  try { ports.assertMemoryStores(request); }
  catch (error) { throw new ScopedPreflightError("memory-binding", error); }
}

function intentRoster(request: ScopedTransferRequest, hubMachine: MachineId): ScopedIntent[] {
  const plan = parseLegacyPlan(request.plan);
  const { phase } = request;
  const { moveId, source, sourcePlacement, destinationPlacement, startedAt } = plan;
  if (source.state !== "running" || !isRoamUuid(hubMachine) || !isRoamUuid(moveId.slice(3)) || !Number.isSafeInteger(source.epoch + 2)) {
    throw new Error("Scoped transfer requires a running source and a verified move");
  }
  const sourceMachine = source.machineId, destinationMachine = destinationPlacement.machineId;
  const returning = phase === "mark-moving" || phase === "pull-source";
  if ((returning ? destinationMachine : sourceMachine) !== hubMachine) throw new Error("Invalid scoped transfer participants");
  const sessionId = source.sessionId;
  const expectedHome: ScopedHome = phase === "commit-home"
    ? { sessionId, machineId: destinationMachine, epoch: source.epoch + 2, moveId, updatedAt: startedAt, state: "running", destination: null }
    : { sessionId, machineId: sourceMachine, epoch: source.epoch + 1, moveId, updatedAt: startedAt, state: "moving", destination: destinationMachine };
  if (!isDeepStrictEqual(request.expectedHome, expectedHome)) throw new Error("Scoped transfer home is not bound to the plan phase");
  const tree: StoreKey = `worktree:${destinationPlacement.repoKey}:${destinationPlacement.workspaceId}`;
  const repo: StoreKey = `repo:${destinationPlacement.repoKey}`;
  const roster: ReadonlyArray<readonly [StoreKey, ScopedRole]> = phase === "push-destination"
    ? [["global", "outward-global"], [tree, "worktree"], [repo, "outward-repo"]]
    : phase === "pull-source" ? [[tree, "worktree"]]
    : phase === "mark-moving" || phase === "commit-home" ? [["global", "home"]] : [];
  const cursors = new Map(request.cursors.map(cursor => [cursor.sender.storeKey, cursor]));
  if (roster.length === 0 || request.cursors.length !== roster.length || cursors.size !== roster.length) throw new Error("Invalid scoped store roster");
  const planDigest = digest(plan);
  const destination = phase === "mark-moving" ? sourcePlacement : destinationPlacement;
  const senderMachine = phase === "pull-source" ? sourceMachine : hubMachine;
  return roster.map(([storeKey, role]) => {
    const cursor = cursors.get(storeKey);
    if (!cursor || cursor.sender.machineId !== senderMachine || !sourcePlacement.stores.includes(storeKey) ||
      !destination.stores.includes(storeKey)) throw new Error("Scoped cursor is not in the plan roster");
    const receiver = cursor.receiver;
    if (receiver.kind === "present" ? receiver.store.machineId !== destination.machineId || receiver.store.storeKey !== storeKey
      : role !== "worktree" || receiver.machineId !== destination.machineId || receiver.storeKey !== storeKey ||
        receiver.placement !== digest(destination) || cursor.after !== 0) throw new Error("Scoped receiver is not bound to the plan placement");
    return { phase, role, planDigest, operationId: digest([moveId, phase, storeKey]), sessionId, moveId,
      expectedHome, hubMachine, sourceMachine, destinationMachine, cursor };
  });
}

async function inspectStore(request: ScopedTransferRequest, intent: ScopedIntent, ports: ScopedRelocatePorts): Promise<ScopedStoreAccess> {
  try {
    const access = await ports.inspect(request, intent);
    if (!isDeepStrictEqual(access.sender, intent.cursor.sender)) throw new Error("Scoped sender pin changed");
    access.assertReady("inspect");
    return access;
  } catch (error) { throw new ScopedPreflightError("mapping", error); }
}

function copyFrame(frame: ScopedFrame): ScopedFrame { return { ...frame, bytes: Buffer.from(frame.bytes) }; }

export async function prepareScopedTransfer(request: ScopedTransferRequest, ports: ScopedRelocatePorts): Promise<ScopedTransferResult<PreparedScopedTransfer>> {
  try {
    request = structuredClone(request);
    const intents = intentRoster(request, ports.hubMachine);
    let remaining = scopedByteLimit(request.maxBytes);
    checkMemory(request, ports);
    const inspected = [];
    for (const intent of intents) inspected.push(await inspectStore(request, intent, ports));
    const frames: ScopedFrame[] = [];
    const unsaved: { op: string; frame: ScopedFrame }[] = [];
    for (const [i, intent] of intents.entries()) {
      const op = intent.operationId;
      const saved = await ports.saved(op);
      if (saved) {
        validateScopedFrame(saved, intent, remaining);
        frames.push(copyFrame(saved));
      } else {
        const source = inspected[i].openSender();
        try {
          const frame = exportScopedExchange(source.db, intent, source.policy, remaining);
          frames.push(frame);
          unsaved.push({ op, frame });
        } finally { source.close(); }
      }
      remaining -= frames[i].byteLength;
    }
    checkMemory(request, ports);
    for (const access of inspected) access.assertReady("inspect");
    for (const { op, frame } of unsaved) await ports.save(op, copyFrame(frame));
    return { kind: "verified", value: { frames } };
  } catch (error) { return fullSync(error); }
}

export function verifyScopedStoreReceipt(db: Db, exchange: ValidatedScopedExchange, admission: ScopedAdmission & { hubMachine: MachineId; sessionHome(id: string): ReplicationHome }): ScopedReceipt {
  const { intent, cut } = exchange.header;
  const verify = () => {
    const stored = readScopedReceipt(db, intent.operationId);
    if (!stored || !isDeepStrictEqual(stored, { intent, cut, receiver: admission.receiver, sha256: exchange.sha256 }))
      throw new Error("Scoped receipt is not durable");
    assertScopedReadBack(db, exchange, admission);
    return stored;
  };
  return db.raw.inTransaction ? verify() : db.raw.transaction(verify).deferred();
}

type OpenedReceiver = ReturnType<ScopedStoreAccess["openReceiver"]>;
type Applied = { receiver: OpenedReceiver; access: ScopedStoreAccess; admission: ScopedAdmission; exchange: ValidatedScopedExchange };

export async function receiveScopedTransfer(request: ScopedTransferRequest, frames: readonly ScopedFrame[],
  ports: ScopedRelocatePorts): Promise<ScopedTransferResult<readonly ScopedReceipt[]>> {
  let possibleEffect = false;
  let stage: "apply" | "read-back" = "apply";
  const applied: Applied[] = [];
  try {
    request = structuredClone(request);
    const intents = intentRoster(request, ports.hubMachine);
    let remaining = scopedByteLimit(request.maxBytes);
    if (intents.length !== frames.length) throw new Error("Incomplete scoped frames");
    const entries = intents.map((intent, i) => {
      const exchange = validateScopedFrame(frames[i], intent, remaining);
      remaining -= frames[i].byteLength;
      return { intent, exchange, frame: copyFrame(frames[i]) };
    });
    checkMemory(request, ports);
    const inspected = [];
    for (const { intent } of entries) inspected.push(await inspectStore(request, intent, ports));
    const unsaved: typeof entries = [];
    for (const entry of entries) {
      const saved = await ports.saved(entry.intent.operationId);
      if (!saved) unsaved.push(entry);
      else {
        validateScopedFrame(saved, entry.intent, request.maxBytes);
        if (saved.sha256 !== entry.frame.sha256 || !saved.bytes.equals(entry.frame.bytes)) throw new Error("Scoped operation bytes changed");
      }
    }
    for (const { intent, frame } of unsaved) await ports.save(intent.operationId, copyFrame(frame));

    // Global first. A box may be at E during inspection, but its other
    // stores require E+1 before opening for writes.
    for (const [i, { intent, exchange }] of entries.entries()) {
      let access = inspected[i];
      for (let attempt = 0; ; attempt++) {
        let receiver: OpenedReceiver | undefined;
        try {
          checkMemory(request, ports);
          access.assertReady("write");
          possibleEffect = true;
          receiver = access.openReceiver();
          const handle = receiver;
          const admission: ScopedAdmission = { receiver: handle.receiver, assertCurrent() {
            checkMemory(request, ports);
            handle.assertCurrent();
          } };
          applyScopedExchange(handle.db, exchange, { ...admission, hubMachine: ports.hubMachine,
            now: ports.now(), effects: handle.effects, sessionHome: id => handle.sessionHome(id) });
          applied.push({ receiver: handle, access, admission, exchange });
          receiver = undefined;
          break;
        } catch (error) {
          if (!(error instanceof MappingFenceError) || attempt !== 0) throw error;
        } finally { receiver?.close(); }
        access = await inspectStore(request, intent, ports);
      }
    }
    stage = "read-back";
    const receipts = applied.map(({ receiver, access, admission, exchange }) => {
      checkMemory(request, ports);
      access.assertReady("read-back");
      return verifyScopedStoreReceipt(receiver.db, exchange, { ...admission, hubMachine: ports.hubMachine, sessionHome: id => receiver.sessionHome(id) });
    });
    return { kind: "verified", value: receipts };
  } catch (error) {
    return possibleEffect ? { kind: "uncertain", reason: stage } : fullSync(error);
  } finally {
    for (const { receiver } of applied.reverse()) {
      try { receiver.close(); } catch { /* Attempt every close after deciding from durable proof. */ }
    }
  }
}
