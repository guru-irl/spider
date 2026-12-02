import type { MachineId, StoreKey } from "@spider/db-core/roam/types";

/** A move waits for this sender's committed cursor, not the latest export. */
export interface StoreCut {
  key: StoreKey;
  sender: MachineId;
  streamId: string;
  through: number;
}

/** Authorizes only the pinned store exchange for one moving home. */
export interface MoveSyncFence {
  hubMachineId: MachineId;
  moveId: import("./relocate/types").RelocateId;
  movingEpoch: number;
}
export interface MoveTransportScope extends MoveSyncFence {
  storeKey?: StoreKey;
}
export interface MoveSyncOptions {
  fence: MoveSyncFence;
  beforeAccept?: () => void;
}
