import { execFileSync } from "node:child_process";
import { Changed, Unpublished, type SnapshotCopy, type SnapshotFileRequest } from "./diagnostic-snapshot-files";
import { snapshotFileSource } from "./diagnostic-snapshot-source";

const snapshotProgram = snapshotFileSource + "\nrunSnapshotFileChild();";
const indexPattern = /^[0-9a-f]{192}$/;
const stampPattern = /^\d+:\d+:\d+:-?\d+:-?\d+$/;
const identityPattern = /^\d+:\d+$/;
const uint32 = (value: number) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

export function snapshotFileRequest(request: Extract<SnapshotFileRequest, { kind: "index" }>): string;
export function snapshotFileRequest(request: Extract<SnapshotFileRequest, { kind: "copy" }>): SnapshotCopy;
export function snapshotFileRequest(request: SnapshotFileRequest): string | SnapshotCopy {
  // POSIX locks belong to the process, so even a read-only fd close in the
  // caller (or in a worker thread) can release the caller's SQLite locks.
  const { NODE_OPTIONS: _options, NODE_PATH: _path, ...env } = process.env;
  const reply = JSON.parse(execFileSync(process.execPath, ["--input-type=module-typescript", "--eval", snapshotProgram], {
    env, input: JSON.stringify(request), encoding: "utf8", maxBuffer: 8192,
    timeout: 15_000, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  })) as { value?: string | SnapshotCopy; error?: { code?: string; message?: string; fingerprint?: string } } | null;
  const invalid = () => new Error("Invalid diagnostic file reader reply");
  if (!reply || typeof reply !== "object") throw invalid();
  if (reply.error !== undefined && reply.value === undefined) {
    const { code, message, fingerprint } = reply.error ?? {};
    if (typeof message !== "string" || code !== undefined && typeof code !== "string") throw invalid();
    if (code === "diagnostic-snapshot-wal-unpublished") {
      if (typeof fingerprint !== "string" || !/^\d+:\d+:[0-9a-f]{192}:[0-9a-f]{64}$/.test(fingerprint)) throw invalid();
      throw new Unpublished(fingerprint);
    }
    if (code === "diagnostic-snapshot-changing" || code === "diagnostic-snapshot-wal-index-missing") throw new Changed(message, code);
    throw Object.assign(new Error(message), { code });
  }
  if (reply.error !== undefined) throw invalid();
  const result = reply.value;
  if (request.kind === "index") {
    if (typeof result !== "string" || !indexPattern.test(result)) throw invalid();
    return result;
  }
  if (!result || typeof result !== "object" || !result.source || result.source.main !== request.main ||
      !stampPattern.test(result.source.main) || typeof result.indexMoving !== "boolean" ||
      ![result.source.walIdentity, result.source.shmIdentity].every(id => id === null || typeof id === "string" && identityPattern.test(id)) ||
      !(result.source.index === null || typeof result.source.index === "string" && indexPattern.test(result.source.index)) ||
      !(result.limit === null || result.limit && [result.limit.frames, result.limit.pages, result.limit.first, result.limit.second].every(uint32))) throw invalid();
  if ((result.limit === null) !== (result.source.index === null) ||
      (result.limit === null) !== (result.source.shmIdentity === null) || result.limit === null && result.source.walIdentity !== null) throw invalid();
  return result;
}
