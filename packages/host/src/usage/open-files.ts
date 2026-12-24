import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename } from "node:path";

/** PIDs that have any of these files open. Throws open-check-unavailable or open-check-failed if it can't tell. */
export function fileHolders(paths: readonly string[], proc = "/proc"): number[] {
  return process.platform === "linux" ? procHolders(paths, proc) : lsofHolders(paths);
}

// lsof also reads fdinfo on Linux. Next to a large file watcher that took 17 s; this takes milliseconds.
function procHolders(paths: readonly string[], proc: string): number[] {
  const identity = (path: string) => { const file = statSync(path, { bigint: true, throwIfNoEntry: false }); return file && `${file.dev}:${file.ino}`; };
  const wanted = new Set(paths.map(identity).filter(Boolean)), names = new Set(paths.filter(existsSync).map(path => basename(realpathSync(path))));
  let pids: string[];
  try { pids = readdirSync(proc).filter(name => /^\d+$/.test(name)); }
  catch { throw new Error("open-check-unavailable"); }
  return pids.filter(pid => {
    const directory = `${proc}/${pid}/fd`;
    let descriptors: string[];
    try { descriptors = readdirSync(directory); }
    catch { if (holdsNothing(`${proc}/${pid}`, directory)) return false; throw new Error("open-check-failed"); }
    return descriptors.some(fd => {
      // Reading the name never waits for the file's mount. Following the descriptor also finds a deleted file.
      try { return names.has(basename(readlinkSync(`${directory}/${fd}`)).replace(/ \(deleted\)$/, "")) && wanted.has(identity(`${directory}/${fd}`)); }
      catch (error) { if (gone(error) || holdsNothing(`${proc}/${pid}`, directory)) return false; throw new Error("open-check-failed"); }
    });
  }).map(Number);
}

const gone = (error: unknown) => ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");

// Skips other users and protected processes such as sshd, whose folder belongs to root, and the user's systemd. Every machine
// has some, and lsof can't read them either. A process that exited, even an unreaped one, holds no files.
function holdsNothing(process_: string, directory: string): boolean {
  try {
    if (statSync(directory).uid !== process.getuid!()) return true;
    const stat = readFileSync(`${process_}/stat`, "utf8");
    return /^\d+ \(systemd\) /.test(stat) || /^Z/.test(stat.split(") ").at(-1)!);
  } catch (error) { return gone(error); }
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
