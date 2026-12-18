import { isSessionRowEntity } from "../session-row-keys";
import type { Change, StoredRecord, Home, LedgerChange, MachineId, ReplicationHome } from "./types";

/** An enrolled peer may publish its own changes, but never home changes. */
export function peerRowSkip(sender: MachineId, author: MachineId, entity: StoredRecord["entity"]): "relayed" | "home" | null {
  if (author !== sender) return "relayed";
  return entity === "session_homes" ? "home" : null;
}

export function hubMayPublishHome(hub: MachineId, sender: MachineId, author: MachineId): boolean {
  return sender === hub && author === hub;
}

export function isMemoryEntity(entity: StoredRecord["entity"]): boolean {
  return entity === "global_memory" || entity === "memory";
}

interface Ownership { author: MachineId | null; sessionId: string | null }
export function peerMayWrite(sender: MachineId, change: Pick<Change, "entity" | "op" | "writerSession">,
  existing: Ownership | null, home: Pick<Home, "machineId"> | null | "unknown"): boolean {
  // A memory row has no owner. The sender still has to prove its change or relay.
  if (isMemoryEntity(change.entity)) return change.writerSession === null;
  const ownsSession = change.writerSession !== null && home !== null && home !== "unknown" && home.machineId === sender;
  if (isSessionRowEntity(change.entity)) {
    return ownsSession && (existing ? existing.sessionId === change.writerSession : change.op === "put");
  }
  if (existing) return existing.sessionId === change.writerSession && (existing.author === sender || ownsSession);
  return change.op === "put" && (change.writerSession === null || home === null || ownsSession);
}

/** Independent peer observations may establish a conflict, not replace an existing session. */
export function peerMayRecordOriginConflict(sender: MachineId, hub: MachineId, origin: MachineId,
  existing: { origin: MachineId; author: MachineId | null }): boolean {
  return origin === sender && existing.origin === existing.author && existing.origin !== hub && existing.origin !== sender;
}

/** A moving home fences the source by advancing its last writable epoch once.
 * No other generation can be inferred from a current home. */
export function frozenLedgerOwner(home: ReplicationHome, moving: Home): Home {
  if (!home || typeof home !== "object" || home.sessionId !== moving.sessionId || home.machineId !== moving.machineId ||
      home.moveId !== moving.moveId || home.epoch !== moving.epoch || home.epoch <= 1 || home.updatedAt !== moving.updatedAt) {
    throw new Error("Ledger writer does not match the moving home");
  }
  return { ...home, epoch: home.epoch - 1 };
}

export function stableLedgerHome(home: ReplicationHome): boolean {
  return !!home && typeof home === "object" && home.destination == null &&
    (home.state == null || home.state === "running" || home.state === "stopped");
}

export function ledgerImportOwner(change: LedgerChange, home: ReplicationHome, sender: MachineId, hub: MachineId,
  moving?: Home): Pick<Home, "sessionId" | "epoch"> {
  const owner = moving ? frozenLedgerOwner(home, moving) : home;
  if ((!moving && !stableLedgerHome(home)) || !owner || typeof owner !== "object" || owner.sessionId !== change.writerSession || owner.machineId !== change.clock.machine ||
      (sender !== hub && sender !== owner.machineId) || change.writerEpoch !== owner.epoch) {
    throw new Error("Ledger writer does not match the authorized home or generation");
  }
  return { sessionId: owner.sessionId, epoch: owner.epoch };
}
