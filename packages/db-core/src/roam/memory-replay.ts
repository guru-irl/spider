import { isMemoryEntity } from "./row-authority";
import type { StoredRecord } from "./types";

export const MEMORY_REPLAY_PREFIX = "memory-replay-v1:";
export const REPO_START_PREFIX: string = `${MEMORY_REPLAY_PREFIX}repo-cut-v1:`;

/** A repo start ties only its original or its single ordinary replay. */
export function sameRepoMemoryStart(entity: StoredRecord["entity"], a: string, b: string): boolean {
  if (entity !== "memory") return false;
  const matches = (start: string, other: string) => {
    if (!start.startsWith(REPO_START_PREFIX)) return false;
    const base = start.slice(REPO_START_PREFIX.length);
    return !!base && !base.startsWith(MEMORY_REPLAY_PREFIX) && !base.startsWith("repo-cut-v1:") &&
      (other === base || other === MEMORY_REPLAY_PREFIX + base);
  };
  return matches(a, b) || matches(b, a);
}

/** Do not let the ordinary replay rule broaden the reserved start namespace. */
export function samePublishedMemoryVersion(entity: StoredRecord["entity"], a: string, b: string): boolean {
  return a.startsWith(REPO_START_PREFIX) || b.startsWith(REPO_START_PREFIX)
    ? sameRepoMemoryStart(entity, a, b) : sameMemoryVersion(entity, a, b);
}

export function isMemoryReplay(entity: StoredRecord["entity"], changeId: string): boolean {
  return isMemoryEntity(entity) && changeId.startsWith(MEMORY_REPLAY_PREFIX);
}

/** Only an original memory version and its deterministic replay can tie. */
export function sameMemoryVersion(entity: StoredRecord["entity"], a: string, b: string): boolean {
  return isMemoryEntity(entity) && a.startsWith(MEMORY_REPLAY_PREFIX) !== b.startsWith(MEMORY_REPLAY_PREFIX) &&
    (a === MEMORY_REPLAY_PREFIX + b || b === MEMORY_REPLAY_PREFIX + a);
}
