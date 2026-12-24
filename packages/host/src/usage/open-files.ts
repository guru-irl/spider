import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";

/** PIDs that have any of these files open. Throws open-check-unavailable or open-check-failed if it can't tell. */
export function fileHolders(paths: readonly string[], proc = "/proc"): number[] {
  return process.platform === "linux" ? procHolders(paths, proc) : lsofHolders(paths);
}

// lsof also reads fdinfo on Linux. Next to a large file watcher that took 17 s; this takes milliseconds.
function procHolders(paths: readonly string[], proc: string): number[] {
  const identity = (path: string) => { const { dev, ino } = statSync(path, { bigint: true }); return `${dev}:${ino}`; };
  const wanted = new Set(paths.map(identity));
  let pids: string[];
  try { pids = readdirSync(proc).filter(name => /^\d+$/.test(name)); }
  catch { throw new Error("open-check-unavailable"); }
  return pids.filter(pid => {
    const directory = `${proc}/${pid}/fd`;
    let descriptors: string[];
    try { descriptors = readdirSync(directory); }
    catch { if (holdsNothing(`${proc}/${pid}`, directory)) return false; throw new Error("open-check-failed"); }
    // This follows the descriptor itself, so it also finds a deleted file.
    return descriptors.some(fd => { try { return wanted.has(identity(`${directory}/${fd}`)); } catch { return false; } });
  }).map(Number);
}

// Other users can't open a 0600 ledger. A process that exited, even an unreaped one, holds no files.
function holdsNothing(process_: string, directory: string): boolean {
  try { return statSync(directory).uid !== process.getuid!() || /^Z/.test(readFileSync(`${process_}/stat`, "utf8").split(") ").at(-1)!); }
  catch (error) { return ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? ""); }
}

function lsofHolders(paths: readonly string[]): number[] {
  const lsof = ["/usr/sbin/lsof", "/usr/bin/lsof"].find(existsSync);
  if (!lsof) throw new Error("open-check-unavailable");
  const result = spawnSync(lsof, ["-w", "-n", "-t", "-f", "--", ...paths], { encoding: "utf8", timeout: 15_000, killSignal: "SIGKILL" });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") throw new Error("open-check-unavailable");
  const pids = String(result.stdout ?? "").trim();
  if (result.error || ![0, 1].includes(result.status ?? -1) || String(result.stderr).trim() || !/^(?:\d+(?:\s+\d+)*)?$/.test(pids)) throw new Error("open-check-failed");
  return pids ? pids.split(/\s+/).map(Number) : [];
}
