import { isSessionRowEntity } from "../session-row-keys";
import type { Change, Entity, Home, MachineId } from "./types";

/** An enrolled peer may publish its own changes, but never home changes. */
export function peerRowSkip(sender: MachineId, author: MachineId, entity: Entity): "relayed" | "home" | null {
  if (author !== sender) return "relayed";
  return entity === "session_homes" ? "home" : null;
}

export function hubMayPublishHome(hub: MachineId, sender: MachineId, author: MachineId): boolean {
  return sender === hub && author === hub;
}

export function isMemoryEntity(entity: Entity): boolean {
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
