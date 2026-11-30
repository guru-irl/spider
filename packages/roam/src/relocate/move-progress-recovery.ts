import { randomUUID } from "node:crypto";
import type { Db } from "@spider/db-core";
import { isMoveProgress, MOVE_PROGRESS_LIMIT, type MoveProgress } from "../../../herdr/assets/shared/feed.js";
import { object, parseCheckpoint } from "./journal";
import { completedMovePhases, phaseForStep } from "./move-progress";
import type { RelocateHome, SessionId } from "./types";

export function readInterruptedMoves(db: Db, hub: string, now: number,
  label: (id: string) => string, readHome: (id: SessionId) => RelocateHome | null): MoveProgress[] {
  // The checkpoint contains the plan. A begin without a checkpoint contains
  // only an argument digest, which cannot identify a session for display.
  const rows = db.prepare(`SELECT op.operation_id, action.result_json
    FROM roam_operations op JOIN roam_operation_actions action ON action.seq = (
      SELECT seq FROM roam_operation_actions WHERE operation_id = op.operation_id
        AND action = 'relocate-checkpoint' ORDER BY seq DESC LIMIT 1
    )
    WHERE op.kind = 'relocate-v0' AND op.result_json IS NULL AND op.machine_id = ?
    ORDER BY action.seq DESC`).iterate(hub) as Iterable<{operation_id: string; result_json: string}>;
  const records = new Map<string, MoveProgress>();
  const knownHome = (id: SessionId) => {
    try { return readHome(id); }
    catch { return null; }
  };
  for (const row of rows) {
    try {
      const checkpoint = parseCheckpoint(object(JSON.parse(row.result_json)).checkpoint);
      const { plan, completed, result } = checkpoint, { sessionId } = plan.source;
      if (plan.moveId !== row.operation_id || records.has(sessionId)) continue;
      const home = knownHome(sessionId), last = completed.at(-1);
      const startPending = result === null && home?.state === "running" && home.moveId === plan.moveId &&
        home.epoch === plan.source.epoch + 2 && (home.machineId === plan.source.machineId || home.machineId === plan.destinationPlacement.machineId);
      const progress: MoveProgress = {
        sessionId, requestId: randomUUID(), moveId: plan.moveId, state: "interrupted", revision: 1, updatedAt: now,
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
