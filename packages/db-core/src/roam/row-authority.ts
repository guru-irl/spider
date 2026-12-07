import { isSessionRowEntity } from "../session-row-keys";
import type { Change, Entity, Home, JsonObject, MachineId } from "./types";

/** An enrolled peer may publish its own changes, but never home changes. */
export function peerRowSkip(sender: MachineId, author: MachineId, entity: Entity): "relayed" | "home" | null {
  if (author !== sender) return "relayed";
  return entity === "session_homes" ? "home" : null;
}

export function hubMayPublishHome(hub: MachineId, sender: MachineId, author: MachineId): boolean {
  return sender === hub && author === hub;
}

interface Ownership { author: MachineId | null; sessionId: string | null }
export function peerMayWrite(sender: MachineId, change: Pick<Change, "entity" | "op" | "writerSession">,
  existing: Ownership | null, home: Pick<Home, "machineId"> | null | "unknown"): boolean {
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

/** Use the normal memory approval queue, without reviving inactive entries. */
export function stagePeerMemoryBody(entity: Entity, body: JsonObject | null): JsonObject | null {
  return (entity === "memory" || entity === "global_memory") && body?.status === "active"
    ? { ...body, status: "staged" } : body;
}
