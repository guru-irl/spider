import { commandEnv } from "../../db-core/src/command-env.js";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { findPiPackageRootFromEntry } from "./pi-spawn";

let ownStartTime: string | null | undefined;
/** Test-only. Model a process whose start identity has not been captured yet. */
export function resetProcessStartTimeForTests(): void { ownStartTime = undefined; }
/** Identity captured immediately after spawn. Linux ticks avoid second-resolution reuse. */
export function processStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid !== process.pid) return readProcessStartTime(pid);
  if (ownStartTime == null) ownStartTime = readProcessStartTime(pid);
  return ownStartTime;
}
function readProcessStartTime(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[0] === "Z" || !fields[19] ? null : `linux:${fields[19]}`;
    }
    if (process.platform === "win32") return null;
    const start = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8", timeout: 1000, windowsHide: true, env: { ...commandEnv(), LC_ALL: "C", TZ: "UTC" },
    }).trim();
    return start ? `posix:${start}` : null;
  } catch { return null; }
}

export function checkProcessIdentity(pid: number, recordedStart?: string | null, probes: { start?: (pid: number) => string | null; command?: (pid: number) => string | null; runId?: string } = {}): { matches: boolean; status: 'same' | 'different' | 'unknown'; reason: string } {
  if (recordedStart) {
    const current = (probes.start ?? processStartTime)(pid);
    if (!current) return { matches: false, status: 'unknown', reason: "Process is missing or its start time cannot be read; no signal sent." };
    if (current !== recordedStart) return { matches: false, status: 'different', reason: "Process start time mismatch; pid identity was lost, no signal sent." };
    return { matches: true, status: 'same', reason: "Process start time matches." };
  }
  const command = (probes.command ?? processCommand)(pid);
  const line = command?.trim() ?? '';
  const executable = line.split(/\s+/)[0].split(/[/\\]/).at(-1);
  const ambiguousPath = /^[/\\]\S+\s+(?![-/\\])[^-]*[/\\]/.test(line) && !line.startsWith(process.execPath + ' ');
  const possiblePi = !executable || ambiguousPath || /^(?:pi(?:\.cmd|\.exe)?|node(?:js)?(?:\.exe)?)$/i.test(executable) || line.startsWith(process.execPath + ' ');
  const matches = !!line && !ambiguousPath && !!possiblePi && looksLikeSubagent(pid, () => command!, probes.runId);
  return { matches, status: matches ? 'same' : possiblePi ? 'unknown' : 'different', reason: matches ? "Legacy command identity confirmed." : possiblePi ? "Legacy process identity could not be confirmed; no signal sent." : "Legacy process belongs to a different executable; no signal sent." };
}

function processLiveness(pid: number): 'alive' | 'gone' | 'unknown' {
  if (!Number.isInteger(pid) || pid <= 0) return 'gone';
  try { process.kill(pid, 0); return 'alive'; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ESRCH' ? 'gone' : code === 'EPERM' ? 'alive' : 'unknown';
  }
}

/** A failed start-time read is not proof that the recorded process is gone. */
export function probeProcessIdentity(pid: number, recordedStart?: string | null): 'same' | 'gone' | 'unknown' {
  const live = processLiveness(pid);
  if (live !== 'alive') return live;
  if (!recordedStart) return 'unknown';
  const checked = checkProcessIdentity(pid, recordedStart);
  return checked.status === 'different' ? 'gone' : checked.status;
}

/** Supervisor attachment must not block the event loop on a slow ps. */
export async function probeProcessIdentityAsync(pid: number, recordedStart?: string | null): Promise<'same' | 'gone' | 'unknown'> {
  if (process.platform === 'linux' || process.platform === 'win32') return probeProcessIdentity(pid, recordedStart);
  const live = processLiveness(pid);
  if (live !== 'alive') return live;
  if (!recordedStart) return 'unknown';
  const start = await new Promise<string | null>(resolve => {
    // A ps stuck in the kernel ignores its own timeout, so stop waiting for it.
    const timer = setTimeout(() => { child?.unref(); resolve(null); }, 1100);
    const finish = (value: string | null) => { clearTimeout(timer); resolve(value); };
    let child: ReturnType<typeof execFile> | undefined;
    try {
      child = execFile('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1000, windowsHide: true, env: { ...commandEnv(), LC_ALL: 'C', TZ: 'UTC' } },
        (error, output) => finish(error || !output.trim() ? null : `posix:${output.trim()}`));
    } catch { finish(null); }
  });
  const current = processLiveness(pid);
  if (current !== 'alive') return current;
  return !start ? 'unknown' : start === recordedStart ? 'same' : 'gone';
}

/**
 * Best-effort: the command line of `pid`, or null if unknown/unsupported.
 * Uses ps on POSIX; returns null on win32, when pid is gone, ps is missing,
 * or permission is denied.
 */
export function processCommand(pid: number): string | null {
  if (process.platform === "win32") return null;
  
  try {
    const output = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf-8",
      timeout: 1000,
      windowsHide: true, env: commandEnv(),
    });
    return output.trim();
  } catch {
    // pid gone, ps missing, EPERM, timeout, or any other error
    return null;
  }
}

function isNodePiCommand(command: string): boolean {
  const line = command.trim();
  let rest: string;
  if (line.startsWith(process.execPath + " ")) {
    rest = line.slice(process.execPath.length + 1);
  } else {
    const match = /^(\S+)\s+(.+)$/.exec(line);
    const executable = match?.[1].split(/[/\\]/).at(-1) ?? "";
    if (!match || !/^(?:node|nodejs)(?:\.exe)?$/.test(executable)) return false;
    rest = match[2];
  }
  const entry = /^(.+?)\s+--mode(?:=|\s+)(?:rpc|json)(?:\s|$)/.exec(rest)?.[1];
  if (!entry || entry.startsWith("-")) return false;
  let realEntry: string;
  try { realEntry = realpathSync(entry); }
  catch {
    return !/\s/.test(entry) && (entry.split(/[/\\]/).at(-1) === "pi" || /[/\\]@earendil-works[/\\]pi-coding-agent[/\\]dist[/\\](?:bundle[/\\])?cli\.js$/.test(entry));
  }
  try { return !!findPiPackageRootFromEntry(realEntry); }
  catch { return false; }
}

/**
 * True when pid's command line still looks like a spawned subagent.
 * 
 * RPC children must run the Pi executable (or its Node CLI entry) and carry
 * a spider-owned subagent-sessions path. An arbitrary RPC Pi session is not
 * a child. Forks also require the expected run's --session-id and matching
 * subagent-sessions/<run-id> directory. Without an expected ID, forks fail closed.
 * Preserve the legacy `--mode json -p` signature for non-fork launches.
 * Unknown command lines fail closed.
 */
export function looksLikeSubagent(
  pid: number,
  probe?: (pid: number) => string | null,
  runId?: string,
): boolean {
  const cmd = probe ? probe(pid) : processCommand(pid);
  if (!cmd) return false;
  
  // Match the distinctive subagent argv signature:
  // Must contain both "--mode json" (or "--mode=json") and "-p"
  const hasJsonMode = cmd.includes("--mode json") || cmd.includes("--mode=json");
  const hasPFlag = / -p(?:\s|$)/.test(cmd);
  
  const tokens = cmd.trim().split(/\s+/);
  const hasFork = tokens.some(token => token === "--fork" || token.startsWith("--fork="));
  if (!hasFork && hasJsonMode && hasPFlag) return true; // Legacy print-mode launches.
  const hasRpcMode = /(?:^|\s)--mode(?:=|\s+)rpc(?:\s|$)/.test(cmd);
  const basename = (s: string) => s.split(/[/\\]/).at(-1) ?? "";
  const directPi = /^pi(?:\.cmd|\.exe)?$/.test(basename(tokens[0]));
  const piExecutable = directPi || isNodePiCommand(cmd);
  if (hasFork) {
    if (!piExecutable || !(hasRpcMode || hasJsonMode && hasPFlag) || !runId) return false;
    const flag = (name: string): string | undefined => {
      const values = tokens.flatMap((token, index) => token === name ? [tokens[index + 1]]
        : token.startsWith(name + "=") ? [token.slice(name.length + 1)] : []);
      return values.length === 1 ? values[0] : undefined;
    };
    const dir = flag("--session-dir")?.replace(/[/\\]+$/, "").split(/[/\\]/);
    return flag("--session-id") === runId && dir?.at(-1) === runId && dir?.at(-2) === "subagent-sessions";
  }
  const spiderSession = /(?:^|\s)--session(?:=|\s+)[^\n]*[/\\]subagent-sessions[/\\][^\n]+\.jsonl(?:\s|$)/.test(cmd);
  return hasRpcMode && piExecutable && spiderSession;
}
