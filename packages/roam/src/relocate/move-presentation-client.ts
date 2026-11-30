import { validUnicode } from "@spider/db-core/roam/hlc";
import { isMachineId } from "../machine-id";
import { requestV0Read } from "./control-socket";
import type { RelocateId, SessionId } from "./types";

export const MOVE_PRESENTATION_KIND = "move-presentation";
export const MOVE_PRESENTATION_LIMIT = 64;
export interface ConfirmedMoveArrival {
  sessionId: SessionId;
  moveId: RelocateId;
  machineId: string;
  alias: string | null;
  homeEpoch: number;
  terminalId: string;
  confirmedAt: number;
}

export function isPresentationMoveId(value: unknown): value is RelocateId {
  return typeof value === "string" && value.startsWith("v0-") && isMachineId(value.slice(3));
}
export function isConfirmedMoveArrival(value: unknown): value is ConfirmedMoveArrival {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return Object.keys(row).length === 7 && typeof row.sessionId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(row.sessionId) &&
    isPresentationMoveId(row.moveId) && isMachineId(row.machineId) &&
    (row.alias === null || validUnicode(row.alias) && row.alias.length <= 255 && !!row.alias.trim() && !/[\x00-\x1f\x7f]/.test(row.alias)) &&
    Number.isSafeInteger(row.homeEpoch) && Number(row.homeEpoch) > 0 && Number.isSafeInteger(row.confirmedAt) && Number(row.confirmedAt) >= 0 &&
    typeof row.terminalId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(row.terminalId) && !row.terminalId.startsWith("pid:");
}
export async function requestMovePresentation(root: string, moveId?: RelocateId): Promise<readonly ConfirmedMoveArrival[]> {
  const result = await requestV0Read(root, MOVE_PRESENTATION_KIND, moveId === undefined ? {} : { moveId });
  if (!Array.isArray(result) || result.length > (moveId === undefined ? MOVE_PRESENTATION_LIMIT : 1) ||
      !result.every(isConfirmedMoveArrival) || new Set(result.map(row => row.moveId)).size !== result.length ||
      moveId !== undefined && result.some(row => row.moveId !== moveId)) throw new Error("Invalid move presentation reply");
  return result;
}
