import { isMemoryEntity } from "./row-authority";
import type { Entity } from "./types";

export const MEMORY_REPLAY_PREFIX = "memory-replay-v1:";

export function isMemoryReplay(entity: Entity, changeId: string): boolean {
  return isMemoryEntity(entity) && changeId.startsWith(MEMORY_REPLAY_PREFIX);
}

/** Only an original memory version and its deterministic replay can tie. */
export function sameMemoryVersion(entity: Entity, a: string, b: string): boolean {
  return isMemoryEntity(entity) && a.startsWith(MEMORY_REPLAY_PREFIX) !== b.startsWith(MEMORY_REPLAY_PREFIX) &&
    (a === MEMORY_REPLAY_PREFIX + b || b === MEMORY_REPLAY_PREFIX + a);
}
