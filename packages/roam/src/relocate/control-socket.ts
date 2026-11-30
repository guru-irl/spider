import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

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
