import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createConnection } from "node:net";

export function v0SocketPath(root: string): string {
  if (resolve(root) !== root) throw new Error("Invalid v0 runtime root");
  const path = join(root, "roam", "relocate.sock");
  if (process.platform === "win32" || Buffer.byteLength(path) > (process.platform === "darwin" ? 103 : 107))
    throw new Error("V0 control socket path is unsupported or too long");
  return path;
}

export function assertPrivateV0Socket(path: string): void {
  const parentPath = dirname(path), parent = lstatSync(parentPath), info = lstatSync(path), uid = process.getuid?.();
  if (!parent.isDirectory() || parent.isSymbolicLink() || realpathSync(parentPath) !== parentPath || !info.isSocket() || info.isSymbolicLink() ||
      uid !== undefined && (parent.uid !== uid || info.uid !== uid) || (parent.mode & 0o777) !== 0o700 || (info.mode & 0o777) !== 0o600)
    throw new Error("Unsafe v0 socket");
}

export class V0ReadInvalidArguments extends Error {
  constructor(kind: string) { super(`V0 ${kind} request refused invalid arguments`); }
}

export const MAX_READ_FRAME: number = 128 * 1024;
export async function requestV0Read(root: string, kind: string, request: object, signal?: AbortSignal,
  limits: { timeoutMs: number; replyBytes: number; onSend?(): void } = { timeoutMs: 1_000, replyBytes: MAX_READ_FRAME }): Promise<unknown> {
  const path = v0SocketPath(root);
  assertPrivateV0Socket(path);
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path });
    // Node keeps the listener of its own signal option after the socket
    // closes, so a caller's lifetime signal would collect one per read.
    const abort = () => { reject(signal?.reason); socket.destroy(); };
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    const chunks: Buffer[] = [];
    let size = 0;
    const deadline = setTimeout(() => socket.destroy(new Error(`V0 ${kind} unavailable`)), limits.timeoutMs);
    socket.once("close", () => { clearTimeout(deadline); signal?.removeEventListener("abort", abort); reject(new Error(`V0 ${kind} socket closed`)); });
    socket.once("error", reject);
    socket.once("connect", () => {
      limits.onSend?.();
      socket.write(`${JSON.stringify({ version: 1, kind, request })}\n`);
    });
    socket.on("data", (bytes: Buffer) => {
      size += bytes.length;
      if (size > limits.replyBytes) socket.destroy(new Error(`V0 ${kind} reply too large`));
      else chunks.push(bytes);
    });
    socket.once("end", () => {
      try {
        const bytes = Buffer.concat(chunks);
        if (bytes.length === 0 || bytes.indexOf(10) !== bytes.length - 1) throw new Error(`Invalid V0 ${kind} frame`);
        const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as Record<string, unknown> | null;
        if (value?.version === 1 && value.error === "invalid-arguments" && Object.keys(value).length === 2)
          throw new V0ReadInvalidArguments(kind);
        if (value?.version !== 1 || value.kind !== kind || Object.keys(value).length !== 3 || !Object.hasOwn(value, "result"))
          throw new Error(`Invalid V0 ${kind} reply`);
        resolve(value.result);
      } catch (error) { reject(error); }
      finally { socket.destroy(); }
    });
  });
}
