import type { Db } from "@spider/db-core";
import type { MachineId } from "@spider/db-core/roam/types";
import { isMoveProgress, MOVE_PROGRESS_LIMIT, type MoveProgress } from "../../../herdr/assets/shared/feed.js";
import { pendingRelocateCheckpoints } from "./journal";
import { completedMovePhases, phaseForStep } from "./move-progress";
import type { RelocateHome, SessionId } from "./types";

export function readInterruptedMoves(db: Db, hub: MachineId, now: number,
  label: (id: string) => string, readHome: (id: SessionId) => RelocateHome | null): MoveProgress[] {
  const records = new Map<SessionId, MoveProgress>();
  for (const { plan, completed, result } of pendingRelocateCheckpoints(db, hub)) {
    try {
      const { sessionId } = plan.source;
      if (records.has(sessionId)) continue;
      const home = readHome(sessionId);
      if (home?.moveId !== plan.moveId) continue;
      // A settled home with no completed mark-moving was rolled back before source publication.
      if (home.state !== "moving" && !completed.includes("mark-moving")) continue;
      const last = completed.at(-1);
      const startPending = result === null && home.state === "running" &&
        home.epoch === plan.source.epoch + 2 && (home.machineId === plan.source.machineId || home.machineId === plan.destinationPlacement.machineId);
      const progress: MoveProgress = {
        sessionId, requestId: plan.moveId, moveId: plan.moveId, state: "interrupted", revision: 1, updatedAt: now,
        sourceLabel: label(plan.source.machineId), destinationLabel: label(plan.destinationPlacement.machineId),
        startedAt: null, phase: startPending ? "starting" : last ? phaseForStep[last] : null, phaseStartedAt: null,
        completedPhases: completedMovePhases(completed, result?.home.state === "stopped"), elapsedMs: null,
        outcome: null, ...(startPending ? { reasonCode: "start-pending" } : {}), availability: { state: "unknown" },
      };
      if (isMoveProgress(progress)) records.set(sessionId, progress);
      if (records.size === MOVE_PROGRESS_LIMIT) break;
    } catch { /* Missing or malformed evidence cannot claim a move outcome. */ }
  }
  return [...records.values()];
}
