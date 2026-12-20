import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { lstatSync, statSync, readFileSync, readlinkSync, readdirSync } from "node:fs";
import { join, isAbsolute, basename } from "node:path";

export type HolderScan = Map<string, readonly number[]> & { skippedUids?: Record<string, number>; fallbackProcesses?: number; requiresPrivate?: boolean; otherHuman?: boolean };

export function assertVisibleProcMounts(mounts: string): void {
  const proc = mounts.split("\n").map(line => line.split(" ")).filter(fields => fields[1] === "/proc" && fields[2] === "proc");
  if (!proc.length || proc.some(fields => !fields[3] || fields[3].split(",").some(option => option.startsWith("hidepid=") && option !== "hidepid=0" && option !== "hidepid=off"))) {
    throw new Error("holder-scan-unavailable");
  }
}

export function productionHolders(paths: readonly string[], options: { platform?: NodeJS.Platform; procRoot?: string } = {}): HolderScan {
  const files = [...new Set(paths)], wanted = new Set(files);
  const skippedUids: Record<string, number> = {};
  let requiresPrivate = false, otherHuman = false, fallbackProcesses = 0;
  const found = new Map<string, Set<number>>();
  const add = (path: string, pid: number) => {
    if (!wanted.has(path)) throw new Error("holder-scan-unmapped");
    const pids = found.get(path) ?? new Set<number>();
    pids.add(pid); found.set(path, pids);
  };
  if ((options.platform ?? process.platform) === "darwin") {
    if (!process.getuid) throw new Error("holder-scan-failed");
    const uid = process.getuid();
    const processes = spawnSync("/bin/ps", ["-axo", "ruid="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (processes.error || processes.signal || processes.status !== 0 || processes.stderr || !processes.stdout.trim()) throw new Error("holder-scan-failed");
    for (const line of processes.stdout.trim().split("\n")) {
      const text = line.trim();
      if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new Error("holder-scan-invalid");
      const other = Number(text);
      if (other !== uid) {
        skippedUids[other] = (skippedUids[other] ?? 0) + 1;
        if (other >= 500) { otherHuman = true; requiresPrivate = true; }
      }
    }
    // lsof is scoped to this UID; system accounts and root are trusted.
    for (let i = 0; i < files.length; i += 200) {
      const chunk = files.slice(i, i + 200), requested = new Set(chunk);
      const output = spawnSync("/usr/sbin/lsof", ["-a", "-u", String(uid), "-F", "pn", "--", ...chunk], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      if (output.error || output.signal || ![0, 1].includes(output.status ?? -1) || output.stderr || (output.status === 0 && !output.stdout)) throw new Error("holder-scan-failed");
      let pid = 0, pendingName = false, fileSeen = false;
      for (const line of output.stdout.split("\n")) {
        if (!line) continue;
        if (line.startsWith("p")) {
          if (pendingName || (pid && !fileSeen)) throw new Error("holder-scan-invalid");
          pid = Number(line.slice(1)); fileSeen = false;
          if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("holder-scan-invalid");
        } else if (line.startsWith("f") && pid && line.length > 1 && !pendingName) {
          pendingName = true; fileSeen = true;
        } else if (line.startsWith("n") && pid && pendingName && requested.has(line.slice(1))) {
          add(line.slice(1), pid); pendingName = false;
        } else throw new Error("holder-scan-invalid");
      }
      if (pendingName || (pid && !fileSeen)) throw new Error("holder-scan-invalid");
    }
  } else if ((options.platform ?? process.platform) === "linux") {
    const proc = options.procRoot ?? "/proc";
    const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code ?? "";
    const vanished = (error: unknown) => ["ENOENT", "ESRCH"].includes(errno(error));
    const denied = (error: unknown) => ["EACCES", "EPERM"].includes(errno(error));
    const failed = (error: unknown): Error => {
      const code = errno(error);
      return new Error(`holder-scan-failed:${/^[A-Z][A-Z0-9]{0,15}$/.test(code) ? code : "UNKNOWN"}`);
    };
    let mounts: string, names: string[], locks: string;
    try { mounts = readFileSync(join(proc, "mounts"), "utf8"); names = readdirSync(proc); }
    catch { throw new Error("holder-scan-failed"); }
    assertVisibleProcMounts(mounts);
    for (const name of names) {
      if (!/^[1-9][0-9]*$/.test(name)) continue;
      let stat: string, status: string;
      try { stat = readFileSync(join(proc, name, "stat"), "utf8"); }
      catch (error) {
        if (vanished(error)) continue;
        if (denied(error)) { fallbackProcesses++; continue; }
        throw failed(error);
      }
      const state = /^\d+ \([\s\S]*\) ([A-Za-z]) /.exec(stat)?.[1];
      if (!state) throw new Error("holder-scan-failed");
      if (state === "Z" || state === "X" || state === "x") continue;
      try { status = readFileSync(join(proc, name, "status"), "utf8"); }
      catch (error) {
        if (vanished(error)) continue;
        if (denied(error)) { fallbackProcesses++; continue; }
        throw failed(error);
      }
      const match = /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]*$/m.exec(status);
      if (!match || !process.getuid) throw new Error("holder-scan-failed");
      const uids = match.slice(1).map(Number), uid = uids[0];
      if (uids.some(value => !Number.isSafeInteger(value))) throw new Error("holder-scan-failed");
      if (uid >= 500 && uid !== process.getuid()) otherHuman = true;
      if (!uids.includes(process.getuid())) {
        skippedUids[uid] = (skippedUids[uid] ?? 0) + 1;
        fallbackProcesses++;
        continue;
      }
      const dir = join(proc, name, "fd");
      let descriptors: string[];
      try { descriptors = readdirSync(dir); } catch (error) {
        if (vanished(error)) continue;
        if (denied(error)) { fallbackProcesses++; continue; }
        throw failed(error);
      }
      let usedFallback = false;
      for (const descriptor of descriptors) {
        let target: string;
        try { target = readlinkSync(join(dir, descriptor)); } catch (error) {
          if (vanished(error)) continue;
          if (denied(error)) { usedFallback = true; continue; }
          throw failed(error);
        }
        if (wanted.has(target)) add(target, Number(name));
      }
      if (usedFallback) fallbackProcesses++;
    }
    try { locks = readFileSync(join(proc, "locks"), "utf8"); }
    catch { throw new Error("holder-scan-failed"); }
    const inodes = new Map<string, string[]>();
    for (const file of files) {
      try {
        const stat = lstatSync(file, { bigint: true });
        // Linux fs/locks.c prints MAJOR:MINOR in hex and inode in decimal.
        // See proc_locks(5), field 6 and kernel fs/locks.c lock_get_status().
        const major = ((stat.dev >> 8n) & 0xfffn) | ((stat.dev >> 32n) & 0xfffff000n);
        const minor = (stat.dev & 0xffn) | ((stat.dev >> 12n) & 0xffffff00n);
        const key = `${major}:${minor}:${stat.ino}`;
        inodes.set(key, [...(inodes.get(key) ?? []), file]);
      } catch (error) { if (!vanished(error)) throw new Error("holder-scan-failed"); }
    }
    for (const line of locks.split("\n")) {
      if (!line.trim()) continue;
      const match = /(?:^|\s)(-?\d+)\s+([0-9a-fA-F]+):([0-9a-fA-F]+):(\d+)(?=\s)/.exec(line);
      if (!match) throw new Error("holder-scan-failed");
      const key = `${BigInt(`0x${match[2]}`)}:${BigInt(`0x${match[3]}`)}:${BigInt(match[4])}`;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid)) throw new Error("holder-scan-failed");
      for (const file of inodes.get(key) ?? []) add(file, pid);
    }
  } else throw new Error("holder-scan-unsupported");
  return Object.assign(new Map([...found].map(([path, pids]) => [path, [...pids].sort((a, b) => a - b)])), { skippedUids, fallbackProcesses, requiresPrivate, otherHuman });
}


export type RetireOpenFile = { pid: number; fd: string; path: string; dev?: string; ino?: string; kind?: "directory" | "unknown" };
export type RetireProcessScan = { rows: readonly RetireOpenFile[]; processes: readonly RetireProcess[]; observed: readonly number[]; uid: number; platform?:'darwin'|'linux' };
export type RetireProcess = { pid: number; uid: number };
export function parseRetireProcessTable(output: string): RetireProcess[] {
  const result: RetireProcess[] = [], seen = new Set<number>();
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    const match = /^\s*(\d+)\s+(\d+)(?:\s+([^\s\x00-\x1f\x7f]+))?\s*$/.exec(line);
    if (!match) throw Error("holder-output-invalid");
    const pid = Number(match[1]), uid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(uid) || seen.has(pid)) throw Error("holder-output-invalid");
    seen.add(pid);
    if (pid > 0 && !/^Z[A-Za-z+<>]*$/.test(match[3] ?? "")) result.push({ pid, uid });
  }
  if (!result.length) throw Error("holder-unavailable");
  return result;
}

export function parseRetireLsof(output: string): RetireOpenFile[] {
  if (!output || !/\0\n*$/.test(output)) throw Error("holder-output-invalid");
  const result: RetireOpenFile[] = [];
  let pid: number | undefined, fd: string | undefined, type: string | undefined, name: string | undefined, dev: string | undefined, ino: string | undefined, hasCwd = false;
  const finish = () => {
    if (fd === undefined) return;
    if (pid === undefined) throw Error("holder-output-invalid");
    if (pid > 0 && (fd === "cwd" || fd === "mem" || /^[0-9]+[rwu]?$/.test(fd))) {
      if (!type) {
        if (/^[0-9]+[rwu]?$/.test(fd) && name && !dev && !ino) {
          if (isAbsolute(name)) {
            if (name.includes("\\") || /[\u0000-\u001f\u007f]/.test(name)) throw Error("holder-output-invalid");
            result.push({ pid, fd, path: name, kind: "unknown" });
          }
          fd = type = name = dev = ino = undefined;
          return;
        }
        throw Error("holder-output-invalid");
      }
      if (fd === "cwd" || type === "REG" || type === "DIR") {
        if (!name || !isAbsolute(name) || name.includes("\\") || /[\u0000-\u001f\u007f]/.test(name)) throw Error("holder-output-invalid");
        if (fd === "cwd") {
          if (type !== "DIR" || hasCwd) throw Error("holder-output-invalid");
          hasCwd = true; result.push({ pid, fd, path: name });
        }
        else if (type === "REG") {
          if (!dev || !ino || !/^0x[0-9a-f]+$/i.test(dev) || !/^[0-9]+$/.test(ino)) throw Error("holder-output-invalid");
          result.push({ pid, fd, path: name, dev: String(BigInt(dev)), ino: String(BigInt(ino)) });
        } else if (type === "DIR") result.push({ pid, fd, path: name, kind: "directory" });
      }
    }
    fd = type = name = dev = ino = undefined;
  };
  for (const raw of output.split("\0")) {
    const field = raw.replace(/^\n+/, "");
    if (!field) continue;
    if (field.startsWith("p")) {
      finish();
      if (pid !== undefined && pid > 0 && !hasCwd) throw Error("holder-output-invalid");
      if (!/^p(?:0|[1-9][0-9]*)$/.test(field) || !Number.isSafeInteger(Number(field.slice(1)))) throw Error("holder-output-invalid");
      pid = Number(field.slice(1)); hasCwd = false;
    } else if (field.startsWith("f")) {
      finish();
      if (pid === undefined || field === "fNOFD" || field.length === 1) throw Error("holder-output-invalid");
      fd = field.slice(1);
    } else if (field.startsWith("t")) {
      if (fd === undefined || type !== undefined || field.length === 1) throw Error("holder-output-invalid");
      type = field.slice(1);
    } else if (field.startsWith("n")) {
      if (fd === undefined || name !== undefined) throw Error("holder-output-invalid");
      name = field.slice(1);
    } else if (field.startsWith("D")) {
      if (fd === undefined || dev !== undefined || field.length === 1) throw Error("holder-output-invalid");
      dev = field.slice(1);
    } else if (field.startsWith("i")) {
      if (fd === undefined || ino !== undefined || field.length === 1) throw Error("holder-output-invalid");
      ino = field.slice(1);
    } else throw Error("holder-output-invalid");
  }
  finish();
  if (pid === undefined || pid > 0 && !hasCwd) throw Error("holder-output-invalid");
  return result;
}


/** Linux supplemental cwd and candidate-transcript scan; file holders use productionHolders. */
export function linuxRetireScan(proc:string,sessionIds:readonly string[],transcriptPaths:readonly {sessionId:string;path:string}[]):RetireProcessScan {
  const uid=process.getuid?.();
  if (uid===undefined) throw Error("holder-unavailable");
  let names:string[];
  try { assertVisibleProcMounts(readFileSync(join(proc,"mounts"),"utf8"));names=readdirSync(proc); }
  catch { throw Error("holder-unavailable"); }
  const processes:RetireProcess[]=[], rows:RetireOpenFile[]=[], observed:number[]=[];
  const vanished=(error:unknown)=>["ENOENT","ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
  const denied=(error:unknown)=>["EACCES","EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
  for (const name of names) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    const dir=join(proc,name), pid=Number(name);
    let stat:string,status:string;
    try {stat=readFileSync(join(dir,"stat"),"utf8");status=readFileSync(join(dir,"status"),"utf8");}
    catch (error) {if (vanished(error)) continue;throw Error("holder-unavailable");}
    const state=/^\d+ \([\s\S]*\) ([A-Za-z]) /.exec(stat)?.[1];
    const match=/^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]*$/m.exec(status);
    if (!state || !match) throw Error("holder-unavailable");
    if (["Z","X","x"].includes(state)) continue;
    const uids=match.slice(1).map(Number), real=uids[0];
    if (!uids.every(Number.isSafeInteger) || !Number.isSafeInteger(pid)) throw Error("holder-unavailable");
    processes.push({pid,uid:real});
    if (!uids.includes(uid)) continue;
    let cwd:string;
    try {cwd=readlinkSync(join(dir,"cwd"));}
    catch (error) {if (vanished(error)) continue;throw Error("holder-unavailable");}
    if (!isAbsolute(cwd) || cwd.endsWith(" (deleted)")) throw Error("holder-unavailable");
    rows.push({pid,fd:"cwd",path:cwd});observed.push(pid);
    let fds:string[];
    try {fds=readdirSync(join(dir,"fd"));}
    catch (error) {
      if (vanished(error)) continue;
      if (denied(error) && !sessionIds.length) continue;
      throw Error("holder-unavailable");
    }
    for (const fd of fds) {
      if (!/^[0-9]+$/.test(fd)) continue;
      let file:string;
      try {file=readlinkSync(join(dir,"fd",fd));}
      catch (error) {
        if (vanished(error)) continue;
        if (denied(error) && !sessionIds.length) continue;
        throw Error("holder-unavailable");
      }
      const plain=file.replace(/ \(deleted\)$/,"");
      const candidate=sessionIds.some(id=>basename(plain).endsWith(`_${id}.jsonl`)) || transcriptPaths.some(row=>row.path===plain);
      if (!candidate) continue;
      if (file!==plain || !isAbsolute(file)) throw Error("holder-unavailable");
      try {
        const identity=statSync(join(dir,"fd",fd),{bigint:true});
        if (!identity.isFile()) throw Error("holder-unavailable");
        rows.push({pid,fd,path:file,dev:String(identity.dev),ino:String(identity.ino)});
      } catch (error) {if (vanished(error)) continue;throw Error("holder-unavailable");}
    }
  }
  return {rows,processes,observed,uid,platform:'linux'};
}

const executeHolder = promisify(execFile);
export async function localRetireScan(_candidates?:readonly string[],_dbPaths?:readonly string[],sessionIds:readonly string[]=[],transcriptPaths:readonly {sessionId:string;path:string}[]=[]):Promise<RetireProcessScan> {
  // An arbitrary custom session filename cannot be ruled out by looking only at
  // conventional names. An unbound path is a hold, not permission to scan all files.
  if (sessionIds.some(id=>!transcriptPaths.some(item=>item.sessionId===id))) throw Error("holder-unavailable");
  if (process.platform === "linux") return linuxRetireScan("/proc",sessionIds,transcriptPaths);
  if (process.platform !== "darwin") throw Error("holder-unavailable");
    if (process.getuid === undefined) throw Error("holder-unavailable");
    const uid = process.getuid();
    const options = { encoding: "utf8" as const, timeout: 30000, maxBuffer: 64 * 1024 * 1024, env: { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: "/dev/null" } };
    let help: string;
    try { const result = await executeHolder("/usr/sbin/lsof", ["-h"], options); help = result.stdout + result.stderr; }
    catch (error) {
      const failure = error as { code?: string | number; stdout?: string; stderr?: string; signal?: string | null };
      if (failure.code !== 1 || failure.signal) throw Error("holder-unavailable");
      help = (failure.stdout ?? "") + (failure.stderr ?? "");
    }
    if (!help.includes("Anyone can list all files")) throw Error("holder-unavailable");
    const processList = await executeHolder("/bin/ps", ["-axo", "pid=,uid=,stat="], options);
    if (processList.stderr.trim()) throw Error("holder-unavailable");
    const expected = parseRetireProcessTable(processList.stdout);
    // Builds without device-cache support omit -D from their help output.
    const cacheArgs = /(?:^|\s)-D(?:\s|,|$)/m.test(help) ? ["-Di"] : [];
    const { stdout, stderr } = await executeHolder("/usr/sbin/lsof", [...cacheArgs, "-nP", "-u", String(uid), "-F0pftnDi"], options);
    if (stderr.trim()) throw Error("holder-unavailable");
    const rows = parseRetireLsof(stdout);
    const observed = stdout.split("\0").map(field => field.replace(/^\n+/, "")).filter(field => /^p[1-9][0-9]*$/.test(field)).map(field => Number(field.slice(1)));
    return { rows, processes: expected, observed, uid, platform:'darwin' };
}
