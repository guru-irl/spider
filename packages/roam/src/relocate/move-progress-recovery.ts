import type { Db } from "@spider/db-core";
import type { MachineId } from "@spider/db-core/roam/types";
import { isMoveProgress, MOVE_PROGRESS_LIMIT, type MoveProgress } from "../../../herdr/assets/shared/feed.js";
import { landedRelayCheckpoints, pendingRelocateCheckpoints } from "./journal";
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
      const relayTarget = plan.version === 1 && plan.relay?.leg === 1 && plan.relay.resume &&
        plan.destinationPlacement.machineId === hub && home.state === "stopped" && home.machineId === hub &&
        home.epoch === plan.source.epoch + 2 ? plan.relay.target : undefined;
      const startPending = result === null && home.state === "running" &&
        home.epoch === plan.source.epoch + 2 && (home.machineId === plan.source.machineId || home.machineId === plan.destinationPlacement.machineId);
      const progress: MoveProgress = {
        sessionId, requestId: plan.moveId, moveId: plan.moveId, state: "interrupted", revision: 1, updatedAt: now,
        sourceLabel: label(plan.source.machineId), destinationLabel: label(relayTarget ?? plan.destinationPlacement.machineId),
        startedAt: null, phase: startPending ? "starting" : last ? phaseForStep[last] : null, phaseStartedAt: null,
        completedPhases: completedMovePhases(completed, result?.home.state === "stopped" || !!relayTarget), elapsedMs: null,
        outcome: null, ...(relayTarget ? { reasonCode: "relay-landed", relayTarget,
          availability: { state: "stopped" as const, machineLabel: label(hub), homeEpoch: home.epoch }, recoveryActions: ["retry-same-route" as const] }
          : { ...(startPending ? { reasonCode: "start-pending" } : {}), availability: { state: "unknown" as const } }),
      };
      if (isMoveProgress(progress)) records.set(sessionId, progress);
      if (records.size === MOVE_PROGRESS_LIMIT) break;
    } catch { /* Missing or malformed evidence cannot claim a move outcome. */ }
  }
  for (const { plan, completed, result } of landedRelayCheckpoints(db, hub)) {
    if (records.size === MOVE_PROGRESS_LIMIT) break;
    if (plan.version !== 1 || !plan.relay) continue;
    try {
      const { sessionId } = plan.source, home = readHome(sessionId);
      if (records.has(sessionId) || home?.state !== "stopped" || home.machineId !== hub || home.moveId !== plan.moveId ||
          home.epoch !== result?.home.epoch) continue;
      const progress: MoveProgress = {
        sessionId, requestId: plan.moveId, moveId: plan.moveId, state: "interrupted", revision: 1, updatedAt: now,
        sourceLabel: label(plan.source.machineId), destinationLabel: label(plan.relay.target),
        startedAt: null, phase: "copying", phaseStartedAt: null, completedPhases: completedMovePhases(completed, true),
        elapsedMs: null, outcome: null, reasonCode: "relay-landed", relayTarget: plan.relay.target,
        availability: { state: "stopped", machineLabel: label(hub), homeEpoch: home.epoch },
        recoveryActions: ["retry-same-route"],
      };
      if (isMoveProgress(progress)) records.set(sessionId, progress);
    } catch { /* Missing or malformed evidence cannot claim a move outcome. */ }
  }
  return [...records.values()];
}
