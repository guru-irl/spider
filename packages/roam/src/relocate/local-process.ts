import { execFile } from "node:child_process";
import { readlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { listIdLockOwners, localBootId } from "@spider/herdr/sessions/id-lock";
import { readPrivateJson } from "@spider/herdr/sessions/registry";

export interface SessionProcess {
  pid: number;
  startIdentity: string;
  command: string;
  ancestryVerified?: false;
}
export interface SessionProcessTree { descendants: readonly SessionProcess[]; groups: readonly number[] }
export interface StopTreeCheck { verifyAncestry: true; targetPid?: number; allowSelf?: true }
interface ProcessRow { pid: number; parent: number; group: number; uid: number; command: string }
const execute = promisify(execFile);
const runOptions = { encoding: "utf8" as const, timeout: 3000, maxBuffer: 4 * 1024 * 1024, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } };

export const processName = (p: {pid:number;command:string}): string => `PID ${p.pid} (${p.command.replace(/[\u0000-\u001f\u007f]/g,"?").slice(0,96)})`;

export function isPiTitle(command: string): boolean {
  return /(?:^|[/\\])pi(?:\.exe)?$/.test(command);
}
export function insideDirectory(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
const piCandidates = (rows: ProcessRow[]) => rows.filter(row => row.uid === process.getuid?.() && isPiTitle(row.command));
async function processes(): Promise<ProcessRow[]> {
  const { stdout } = await execute("/bin/ps", ["-ww", "-A", "-o", "pid=,ppid=,pgid=,uid=,stat=,comm="], runOptions);
  return stdout.trimEnd().split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) throw new Error("Local process inventory could not be read");
    return match[5].startsWith("Z") ? [] : [{pid: Number(match[1]), parent: Number(match[2]), group: Number(match[3]), uid: Number(match[4]), command: match[6]}];
  });
}

/** Collect identities before shutdown can reparent the children. Do not assume an entire OS process group belongs to pi. */
export async function localProcessTree(pid: number, stop?: StopTreeCheck): Promise<SessionProcessTree> {
  const byParent = new Map<number, ProcessRow[]>(), groups: number[] = [];
  for (const row of await processes()) {
    if (row.pid === pid && row.group === pid) groups.push(pid);
    const siblings = byParent.get(row.parent) ?? [];
    siblings.push(row);
    byParent.set(row.parent, siblings);
  }
  const found: SessionProcess[] = [], seen = new Set([pid]);
  const ancestry = stop && new Map<number, ProcessRow>();
  const remaining = [pid];
  while (remaining.length) for (const child of byParent.get(remaining.pop()!) ?? []) {
    if (seen.has(child.pid)) continue;
    seen.add(child.pid);
    if (child.uid !== process.getuid?.() || child.pid === process.pid && !(stop?.allowSelf && stop.targetPid === process.pid))
      throw new Error("Local process tree is not owned by this user");
    ancestry?.set(child.pid, child);
    if (stop?.targetPid === undefined || child.pid === stop.targetPid) {
      const startIdentity = processStartIdentity(child.pid);
      if (startIdentity !== null) {
        found.push({pid: child.pid, startIdentity, command: child.command});
        if (child.group === child.pid) groups.push(child.group);
      }
    }
    remaining.push(child.pid);
  }
  if (ancestry && found.length) {
    // ps gives parent links, while birth is sampled separately. A PID reused
    // between those reads must still be under the same ancestry afterwards.
    const latest = new Map((await processes()).map(row => [row.pid, row]));
    const verified = new Set([pid]);
    for (const [memberPid, before] of ancestry) {
      const after = latest.get(memberPid);
      if (after?.parent === before.parent && after.uid === before.uid && verified.has(before.parent)) verified.add(memberPid);
    }
    for (const member of found) if (!verified.has(member.pid)) member.ancestryVerified = false;
  }
  return {descendants: found.reverse(), groups};
}

/** A group can still have writers after its leader has exited. Observe only. */
export async function localGroupBlockers(groups: readonly number[]): Promise<readonly string[]> {
  return groups.length ? (await processes()).filter(row => groups.includes(row.group)).map(processName) : [];
}

async function darwinCwds(pids: readonly number[]): Promise<ReadonlyMap<number, string>> {
  const result = new Map<number, string>();
  let output: string;
  // lsof's command field contains the executable name (often node), not the
  // mutable pi title. Use the PIDs found by ps, not `lsof -c pi`.
  try { ({stdout: output} = await execute("/usr/sbin/lsof", ["-nP", "-a", "-p", pids.join(","), "-d", "cwd", "-F0pfn"], runOptions)); }
  catch (error) {
    const e = error as {code?: unknown; stdout?: string; stderr?: string};
    if (e.code !== 1 || e.stderr) throw error;
    output = e.stdout ?? "";
  }
  let pid: number | null = null;
  for (const raw of output.split("\0")) {
    const field = raw.replace(/^\n+/, "");
    if (field.startsWith("p")) pid = Number(field.slice(1));
    if (field.startsWith("n") && pid !== null) result.set(pid, field.slice(1));
  }
  return result;
}

async function currentBootLockOwners(lockRoot: string) {
  const owners = await listIdLockOwners(lockRoot);
  const bootId = owners.length ? await localBootId() : "";
  return bootId ? owners.filter(owner => owner.bootId === bootId) : [];
}

async function subagentSession(child: ProcessRow, parent: ProcessRow | undefined): Promise<string | undefined> {
  if (!parent || parent.uid !== child.uid) return;
  const birth = processStartIdentity(parent.pid);
  if (!birth) return;
  const { stdout } = await execute("/bin/ps", ["-ww", "-p", String(parent.pid), "-o", "command="], runOptions);
  const request = /\/subagent-supervisor\.mjs (\/[^\r\n]+\/request\.json)(?: \d+)?$/.exec(stdout.trim())?.[1];
  if (!request) return;
  // The supervisor unlinks the request after publishing the state with both births.
  const directory = dirname(request);
  const state = await readPrivateJson(join(directory, "state.json"), async handle => {
    if ((await handle.stat()).uid !== child.uid) throw new Error("Supervisor state is not owned locally");
  }, 64 * 1024) as Record<string, unknown> | null;
  if (state?.version === 1 && state.directory === directory && state.supervisorPid === parent.pid &&
      state.supervisorStartTime === birth && state.childPid === child.pid &&
      typeof state.sessionId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(state.sessionId) &&
      processStartIdentity(parent.pid) === birth && typeof state.childStartTime === "string" &&
      state.childStartTime === processStartIdentity(child.pid)) return state.sessionId;
}

export async function localPiInventory(): Promise<readonly { pid: number; birth: string; cwd?: string }[]> {
  const inventory = await processes(), candidates = piCandidates(inventory);
  if (!candidates.length) return [];
  const darwin = process.platform === 'darwin' ? await darwinCwds(candidates.map(row => row.pid)) : undefined;
  if (!darwin && process.platform !== 'linux') throw Error('Local Pi inventory unavailable');
  const result: { pid: number; birth: string; cwd?: string }[] = [];
  for (const row of candidates) {
    const birth = processStartIdentity(row.pid);
    if (!birth) continue;
    try { if (await subagentSession(row, inventory.find(parent => parent.pid === row.parent))) continue; }
    catch { /* Its parent may have just exited. Not proven a subagent, so name it. */ }
    let cwd = darwin?.get(row.pid);
    if (!darwin) try { cwd = await readlink(`/proc/${row.pid}/cwd`); } catch { /* Folder unavailable. */ }
    if (processStartIdentity(row.pid) === birth) result.push({ pid: row.pid, birth, ...(cwd && isAbsolute(cwd) ? { cwd } : {}) });
  }
  return result;
}

export async function locklessPiInCheckout(checkout: string, scope: { lockRoot: string; sessionId: string },
  environment: { platform: NodeJS.Platform; readCwd: (pid: number) => Promise<string> } = {
    platform: process.platform, readCwd: pid => readlink(`/proc/${pid}/cwd`),
  }): Promise<readonly string[]> {
  const inventory = await processes();
  const candidates = piCandidates(inventory);
  if (!candidates.length) return [];
  const darwin = environment.platform === "darwin" ? await darwinCwds(candidates.map(row => row.pid)) : undefined;
  if (!darwin && environment.platform !== "linux") throw new Error("Local pi cwd inspection is unavailable");
  let owners: ReturnType<typeof currentBootLockOwners> | undefined;
  async function ownerSession(row: ProcessRow): Promise<string | undefined> {
    try {
      const records = (await (owners ??= currentBootLockOwners(scope.lockRoot))).filter(owner => owner.identity.pid === row.pid);
      const birth = records.length ? processStartIdentity(row.pid) : null;
      const matches = records.filter(owner => owner.identity.startIdentity === birth);
      // A failed release during a session switch can leave the old lock held.
      return matches.find(owner => owner.sessionId === scope.sessionId)?.sessionId ?? matches[0]?.sessionId
        ?? await subagentSession(row, inventory.find(parent => parent.pid === row.parent));
    } catch { return undefined; } // Unreadable state or an unverified birth cannot clear a blocker.
  }
  const blockers: string[] = [];
  for (const row of candidates) {
    let cwd = darwin?.get(row.pid);
    if (!darwin) {
      try { cwd = await environment.readCwd(row.pid); }
      catch { /* A live PID without a readable cwd is uncertain. */ }
    }
    if (cwd && isAbsolute(cwd)) {
      if (!insideDirectory(checkout, cwd)) continue;
      const owner = await ownerSession(row);
      if (owner === scope.sessionId || !owner && processStartIdentity(row.pid) !== null) blockers.push(`PID ${row.pid} (pi${owner ? "; this session" : ""})`);
    } else {
      if (processStartIdentity(row.pid) !== null) blockers.push(`PID ${row.pid} (pi; working folder unavailable)`);
    }
  }
  return blockers;
}
