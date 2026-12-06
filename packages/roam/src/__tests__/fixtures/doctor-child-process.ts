import type { ExecFileSyncOptions } from "node:child_process";
import { snapshotFileSource } from "../../diagnostic-snapshot-source";

export function doctorChildProcess(original: typeof import("node:child_process")): Record<string, unknown> {
  const blocked = () => { throw new Error("Unexpected process launch in fixture"); };
  const execFileSync = (file: string, args?: readonly string[], options?: ExecFileSyncOptions) => {
    if ((file === "ps" || file === "/bin/ps") && args?.[0] === "-p" &&
        args[1] === String(process.pid) && args[2] === "-o" && args[3] === "lstart=") return "fixture-start";
    if (file === "sqlite3" && args?.length === 1 && args[0] === "--version") return "3.42.0";
    // Doctor reads the fixtures' real SQLite commits. Keep the snapshot reader
    // in a separate process so closing its file descriptors cannot drop locks.
    if (file === process.execPath && args?.length === 3 && args[0] === "--input-type=module-typescript" &&
        args[1] === "--eval" && args[2] === snapshotFileSource + "\nrunSnapshotFileChild();") {
      return original.execFileSync(file, args, options);
    }
    return blocked();
  };
  const safe = { exec: blocked, execFile: blocked, execFileSync, execSync: blocked, fork: blocked, spawn: blocked, spawnSync: blocked };
  return { ...original, ...safe, default: { ...original, ...safe } };
}
