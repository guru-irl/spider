import { validUnicode } from "@spider/db-core/roam/hlc";
import type { MachineId } from "@spider/db-core/roam/types";
import type { RelocateHome, RunningHome, SessionId, SessionPlacement, SettledHome, StoppedHome } from "./types";
import type { ConfigReview, WorkspaceConfigHold } from "./project-config";

export type StopMode = "graceful" | "hard";
export type OwnerGeneration = { pid: number; startIdentity: string; bootId: string };
type SessionActionRequest = { operationId: string; sessionId: SessionId; machineId: MachineId; homeEpoch: number };
export type StartRequest = SessionActionRequest & { configReview?: string };
export type StopRequest = SessionActionRequest & { mode: StopMode };
export const stopRecordKinds = ["relocate-stop-proof", "relocate-stop-mode", "relocate-managed"] as const;
export type StopRecordKind = typeof stopRecordKinds[number];
export type StopRecordBlocker = { kind: "record"; record: StopRecordKind; sessionId: SessionId | null };
export type StopBlocker = { kind: "job"; id: string; cancelFromOwner: boolean } | { kind: "check"; reason: string } | StopRecordBlocker;

/** The box, remote reply decoder and cached observation use the same blocker shape. */
export function decodeStopBlocker(value: unknown): StopBlocker {
  const invalid = () => new Error("Invalid v0 Stop blocker");
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) throw invalid();
  const row = value as Record<string, unknown>;
  const exact = (...keys: string[]) => Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key));
  const text = (value: unknown): value is string => validUnicode(value) && value.length <= 4096 && !!value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
  if (row.kind === "check" && exact("kind", "reason") && text(row.reason)) return { kind: row.kind, reason: row.reason };
  if (row.kind === "job" && exact("kind", "id", "cancelFromOwner") && text(row.id) && typeof row.cancelFromOwner === "boolean")
    return { kind: row.kind, id: row.id, cancelFromOwner: row.cancelFromOwner };
  const record = stopRecordKinds.find(kind => kind === row.record);
  if (row.kind === "record" && exact("kind", "record", "sessionId") && record && (row.sessionId === null || text(row.sessionId)))
    return { kind: row.kind, record, sessionId: row.sessionId as SessionId | null };
  throw invalid();
}
export type StopObservation = {
  sessionId: SessionId;
  machineId: MachineId;
  home: RelocateHome | null;
  bootId: string | null;
  observedAt: number | null;
  evidence:
    | { kind: "checking" }
    | { kind: "pending"; reason: string; blockers: readonly StopBlocker[] }
    | { kind: "confirmed"; owner: OwnerGeneration | null };
};

export type CoreStatus = "running" | "stopping" | "stopped" | "stop-pending" | "starting" | "moving";
export type SessionStatus = {
  sessionId: SessionId;
  machineId: MachineId | null;
  homeEpoch: number | null;
  homeState: RelocateHome["state"] | null;
  status: CoreStatus | null;
  reason: string | null;
  observedAt: number | null;
  workspaceConfigHold?: WorkspaceConfigHold;
};
export type SessionOutcome = SessionStatus & { operationId: string; outcome: "complete" | "pending" | "refused" };

export type SessionTransition = {
  operationId: string;
  expected: RelocateHome;
  // Set by the hub using operator-facing reasons, never a raw transport error.
  contactReason: string | null;
} & (
  | {
    action: "stop" | "relocate" | "force";
    committed: StoppedHome;
    mode: StopMode;
    displaced: readonly MachineId[];
    observations: readonly StopObservation[];
    workspaceConfigHold?: WorkspaceConfigHold;
  }
  | { action: "start"; committed: RunningHome; observedAt: number | null }
);

export type OperationBinding =
  | { action: "stop"; request: StopRequest; committed: StoppedHome }
  | { action: "start"; request: StartRequest; committed: RunningHome };

export interface SessionStopStore {
  current(id: SessionId): SessionTransition | null;
  list(): readonly SessionTransition[];
  operation(id: string): OperationBinding | null;
  write(record: SessionTransition, binding?: OperationBinding): undefined;
  configReview?(home: SettledHome, placement?: SessionPlacement): ConfigReview | undefined;
  clearConfigReview?(placement: SessionPlacement, generation: string): boolean;
}
