import { isMoveProgress, MOVE_PROGRESS_LIMIT, type MoveProgress } from "../../../herdr/assets/shared/feed.js";
import { requestV0Read } from "./control-socket";

export const MOVE_PROGRESS_KIND = "move-progress";

export async function requestMoveProgress(root: string, signal?: AbortSignal): Promise<readonly MoveProgress[]> {
  const result = await requestV0Read(root, MOVE_PROGRESS_KIND, {}, signal);
  if (!Array.isArray(result) || result.length > MOVE_PROGRESS_LIMIT) throw new Error("Invalid move progress reply");
  const rows = result.filter(isMoveProgress);
  if (new Set(rows.map(row => row.sessionId)).size !== rows.length) throw new Error("Invalid move progress reply");
  return rows;
}
