import { createConnection } from "node:net";
import { isMoveProgress, MOVE_PROGRESS_LIMIT, type MoveProgress } from "../../../herdr/assets/shared/feed.js";
import { assertPrivateV0Socket, v0SocketPath } from "./control-socket";

export const MOVE_PROGRESS_KIND = "move-progress";
const MAX_FRAME = 128 * 1024;

export async function requestMoveProgress(root: string, signal?: AbortSignal): Promise<readonly MoveProgress[]> {
  const path = v0SocketPath(root);
  assertPrivateV0Socket(path);
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path, signal });
    const chunks: Buffer[] = [];
    let size = 0;
    const deadline = setTimeout(() => socket.destroy(new Error("Move progress unavailable")), 1_000);
    socket.once("close", () => { clearTimeout(deadline); reject(new Error("Move progress socket closed")); });
    socket.once("error", reject);
    socket.once("connect", () => socket.write(`${JSON.stringify({ version: 1, kind: MOVE_PROGRESS_KIND, request: {} })}\n`));
    socket.on("data", (bytes: Buffer) => {
      size += bytes.length;
      if (size > MAX_FRAME) socket.destroy(new Error("Move progress reply too large"));
      else chunks.push(bytes);
    });
    socket.once("end", () => {
      try {
        const bytes = Buffer.concat(chunks);
        if (bytes.length === 0 || bytes.indexOf(10) !== bytes.length - 1) throw new Error("Invalid move progress frame");
        const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown> | null;
        if (value?.version !== 1 || value.kind !== MOVE_PROGRESS_KIND || Object.keys(value).length !== 3 ||
            !Array.isArray(value.result) || value.result.length > MOVE_PROGRESS_LIMIT || !value.result.every(isMoveProgress) ||
            new Set(value.result.map(row => row.sessionId)).size !== value.result.length) throw new Error("Invalid move progress reply");
        resolve(value.result);
      } catch (error) { reject(error); }
      finally { socket.destroy(); }
    });
  });
}
