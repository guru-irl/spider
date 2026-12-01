import type { MachineId, StoreKey } from "@spider/db-core/roam/types";

/** A move waits for this sender's committed cursor, not the latest export. */
export interface StoreCut {
  key: StoreKey;
  sender: MachineId;
  streamId: string;
  through: number;
}
