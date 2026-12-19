import type { SCHEMA_VERSION } from "../schema-version";
import type { Home, MachineId, StoreKey } from "./types";

export type ScopedPhase = "mark-moving" | "pull-source" | "push-destination" | "commit-home";
export type ScopedRole = "home" | "worktree" | "outward-global" | "outward-repo";
export type ScopedHome = Home & (
  | { state: "moving"; destination: MachineId; moveId: string }
  | { state: "running"; destination: null; moveId: string }
);
export type ScopedStream = { storeKey: StoreKey; machineId: MachineId; stream: string };
export type ScopedPresentReceiver = { kind: "present"; store: ScopedStream; instance: string };
export type ScopedReceiver = ScopedPresentReceiver
  | { kind: "absent"; storeKey: StoreKey; machineId: MachineId; placement: string };
export type ScopedCursor = { sender: ScopedStream; receiver: ScopedReceiver; after: number };
export type ScopedIntent = {
  phase: ScopedPhase; role: ScopedRole; planDigest: string; operationId: string;
  sessionId: string; moveId: string; expectedHome: ScopedHome;
  hubMachine: MachineId; sourceMachine: MachineId; destinationMachine: MachineId;
  cursor: ScopedCursor;
  startup?: { version: 1 | 2; through: number; sourceInstance: string; capture: string };
};
export type ScopedParent = {
  entity: "sessions" | "runs"; rowKey: string; originMachine: MachineId;
  changeId: string; sha256: string;
  evidence: "prefix" | "delta";
};
export type ScopedPrefix = { home: { count: number; sha256: string } | null; parents: readonly ScopedParent[] };
export type ScopedHeader = { version: 1; schema: typeof SCHEMA_VERSION; intent: ScopedIntent; cut: number; count: number; prefix: ScopedPrefix };
export type ScopedFrame = { bytes: Buffer; byteLength: number; sha256: string };
