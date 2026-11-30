import type { Db } from "@spider/db-core";
import { decodeManagedHome, sameManagedHome } from "./home";
import { object } from "./journal";
import { isConfirmedMoveArrival, MOVE_PRESENTATION_LIMIT, type ConfirmedMoveArrival, type MovePresentationRequest } from "./move-presentation-client";
import type { RelocateHome, SessionId } from "./types";

const RECENT_MS = 10 * 60_000;

/** Discover recent confirmed arrivals even after the in-memory progress cache is lost. */
export function readConfirmedMoveArrivals(db: Db, hub: string, now: number, { moveId, includeUndone }: MovePresentationRequest,
  currentHome: (id: SessionId) => RelocateHome | null, route: (machineId: string) => string | null | undefined): ConfirmedMoveArrival[] {
  const rows = db.prepare(`SELECT operation_id, completed_at, result_json FROM roam_operations
    WHERE kind = 'relocate-v0' AND machine_id = ? AND result_json IS NOT NULL AND completed_at >= ?
      ${moveId === undefined ? "" : "AND operation_id = ?"}
    ORDER BY completed_at DESC, operation_id DESC LIMIT ?`).all(hub, now - RECENT_MS,
      ...(moveId === undefined ? [MOVE_PRESENTATION_LIMIT] : [moveId, 1])) as { operation_id: string; completed_at: number; result_json: string }[];
  const arrivals: ConfirmedMoveArrival[] = [];
  for (const row of rows) {
    try {
      const result = object(object(JSON.parse(row.result_json)).result);
      const undone = includeUndone && result.disposition === "undone";
      if ((result.disposition !== "relocated" && !undone) || result.moveId !== row.operation_id) continue;
      const home = decodeManagedHome(object(result.home));
      if (home.state !== "running" || home.moveId !== row.operation_id || !sameManagedHome(currentHome(home.sessionId), home)) continue;
      const arrival = { sessionId: home.sessionId, moveId: home.moveId, homeEpoch: home.epoch, machineId: home.machineId,
        alias: route(home.machineId), terminalId: result.terminal, confirmedAt: row.completed_at,
        ...(undone && { outcome: "undone" }) };
      if (isConfirmedMoveArrival(arrival)) arrivals.push(arrival);
    } catch { /* Missing or malformed evidence never authorizes a presentation. */ }
  }
  return arrivals;
}
