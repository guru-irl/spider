import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { lstatSync, statSync, readFileSync, readlinkSync, readdirSync } from "node:fs";
import { join, isAbsolute, basename } from "node:path";

export type HolderScan = Map<string, readonly number[]> & { skippedUids?: Record<string, number>; fallbackProcesses?: number; requiresPrivate?: boolean; otherHuman?: boolean; linux?: boolean };

export function parseLinuxUidMin(text:string):number {
  const lines=text.split('\n').map(line=>line.replace(/#.*/, '').trim()).filter(line=>/^UID_MIN(?:\s|$)/.test(line));
  if (!lines.length) return 1000;
  if (lines.length!==1 || !/^UID_MIN\s+[0-9]+$/.test(lines[0])) throw Error('holder-unavailable');
  const value=Number(lines[0].split(/\s+/)[1]);
  if (!Number.isSafeInteger(value) || value<1 || value>0xffffffff) throw Error('holder-unavailable');
  return value;
}
function linuxUidMin(file='/etc/login.defs'):number {
  try {return parseLinuxUidMin(readFileSync(file,'utf8'));}
  catch (error) {if ((error as NodeJS.ErrnoException).code==='ENOENT') return 1000;throw Error('holder-unavailable');}
}
function decodeLsofName(raw:Buffer):string {
  const bytes:number[]=[];
  for (let i=0;i<raw.length;i++) {
    if (raw[i]!==0x5c) {bytes.push(raw[i]);continue;}
    if (raw[i+1]===0x5c) {bytes.push(0x5c);i++;continue;}
    const hex=raw.subarray(i+2,i+4).toString('ascii');
    if (raw[i+1]!==0x78 || hex.length!==2 || !/^[0-9a-f]{2}$/i.test(hex)) throw Error('holder-output-invalid');
    bytes.push(Number.parseInt(hex,16));i+=3;
  }
  let value:string;
  try {value=new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(bytes));} catch {throw Error('holder-output-invalid');}
  if (/[\u0000-\u001f\u007f]/.test(value)) throw Error('holder-output-invalid');
  return value;
}

export function assertVisibleProcMounts(mounts: string): void {
  const proc = mounts.split("\n").map(line => line.split(" ")).filter(fields => fields[1] === "/proc" && fields[2] === "proc");
  if (!proc.length || proc.some(fields => !fields[3] || fields[3].split(",").some(option => option.startsWith("hidepid=") && option !== "hidepid=0" && option !== "hidepid=off"))) {
    throw new Error("holder-scan-unavailable");
  }
}

export function productionHolders(paths: readonly string[], options: { platform?: NodeJS.Platform; procRoot?: string; loginDefs?:string; allProcesses?:boolean } = {}): HolderScan {
  const files = [...new Set(paths)], wanted = new Set(files);
  const skippedUids: Record<string, number> = {};
  let requiresPrivate = false, otherHuman = false, fallbackProcesses = 0;
  const found = new Map<string, Set<number>>();
  const add = (path: string, pid: number) => {
    if (!wanted.has(path)) throw new Error("holder-scan-unmapped");
    const pids = found.get(path) ?? new Set<number>();
    pids.add(pid); found.set(path, pids);
  };
  try {
  if ((options.platform ?? process.platform) === "darwin") {
    return productionAllHolders(files,{platform:'darwin'});
  } else if ((options.platform ?? process.platform) === "linux") {
    const proc = options.procRoot ?? "/proc", humanUidMin=linuxUidMin(options.loginDefs);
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
    const identities=new Map<string,string[]>(), births=new Map<string,string>(), processUids=new Map<string,string>();
    const incompleteOwn=new Set<string>(), selectedLockPids=new Set<number>();
    const birthOf=(value:string)=>{
      const tail=/^\d+ \([\s\S]*\) ([A-Za-z]) (.*)$/.exec(value.trim());
      if (!tail) throw Error('holder-scan-failed');
      if (['Z','X','x'].includes(tail[1])) return null;
      const fields=[tail[1],...tail[2].split(/\s+/)],birth=fields[19];
      if (!birth || !/^[0-9]+$/.test(birth)) throw Error('holder-scan-failed');
      return birth;
    };
    if (options.allProcesses) for (const file of files) {
      try {const info=lstatSync(file,{bigint:true});if (!info.isFile() || info.isSymbolicLink()) throw Error('holder-scan-failed');
        const key=`${info.dev}:${info.ino}`;identities.set(key,[...(identities.get(key) ?? []),file]);}
      catch (error) {if (!vanished(error)) throw failed(error);}
    }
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
      if (options.allProcesses) {const birth=birthOf(stat);if (!birth) continue;births.set(name,birth);}
      try { status = readFileSync(join(proc, name, "status"), "utf8"); }
      catch (error) {
        if (vanished(error)) continue;
        if (denied(error)) { fallbackProcesses++; continue; }
        throw failed(error);
      }
      const match = /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]*$/m.exec(status);
      if (!match || !process.getuid) throw new Error("holder-scan-failed");
      const uids = match.slice(1).map(Number), uid = uids[0], currentUid=process.getuid();
      if (uids.some(value => !Number.isSafeInteger(value))) throw new Error("holder-scan-failed");
      const own=uids.includes(currentUid);
      const human=uids.some(value=>value>=humanUidMin && value!==currentUid);
      if (human) {otherHuman = true;requiresPrivate=true;}
      if (options.allProcesses) processUids.set(name,uids.join(':'));
      if (!own) {
        skippedUids[uid] = (skippedUids[uid] ?? 0) + 1;
        if (!options.allProcesses || !human) continue;
      }
      const dir = join(proc, name, "fd");
      let descriptors: string[];
      try { descriptors = readdirSync(dir); } catch (error) {
        if (vanished(error)) continue;
        if (denied(error)) {
          if (own) incompleteOwn.add(name);
          continue;
        }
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
        if (options.allProcesses) {
          try {const info=statSync(join(dir,descriptor),{bigint:true});for (const file of identities.get(`${info.dev}:${info.ino}`) ?? []) add(file,Number(name));}
          catch (error) {if (vanished(error)) continue;if (denied(error)) {usedFallback=true;continue;}throw failed(error);}
        }
      }
      if (usedFallback && own) incompleteOwn.add(name);
    }
    if (options.allProcesses) {
      let again:string[];
      try {again=readdirSync(proc);} catch {throw Error('holder-scan-failed');}
      for (const name of again.filter(value=>/^[1-9][0-9]*$/.test(value))) {
        try {
          const birth=birthOf(readFileSync(join(proc,name,'stat'),'utf8'));
          if (!birth) continue;
          const status=readFileSync(join(proc,name,'status'),'utf8');
          const match=/^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]*$/m.exec(status);
          if (!match || !process.getuid) throw Error('holder-scan-failed');
          const uids=match.slice(1).map(Number);
          if (uids.some(value=>!Number.isSafeInteger(value))) throw Error('holder-scan-failed');
          const human=uids.some(value=>value>=humanUidMin && value!==process.getuid!());
          if (human) {otherHuman=true;requiresPrivate=true;}
          if ((uids.includes(process.getuid()) || human) && (births.get(name)!==birth || processUids.get(name)!==uids.join(':'))) fallbackProcesses++;
        } catch (error) {if (vanished(error)) continue;if (denied(error)) {fallbackProcesses++;continue;}throw error;}
      }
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
      for (const file of inodes.get(key) ?? []) {add(file, pid);selectedLockPids.add(pid);}
    }
    for (const name of incompleteOwn) {
      if (!nonSpiderCommand(join(proc,name)) || selectedLockPids.has(Number(name))) fallbackProcesses++;
    }
  } else throw new Error("holder-scan-unsupported");
  } catch (error) {
    if ((options.platform ?? process.platform)==='linux' && error instanceof Error && found.size) Object.defineProperty(error, 'partialHolderPaths', {value:[...found.keys()]});
    throw error;
  }
  const result=Object.assign(new Map([...found].map(([path, pids]) => [path, [...pids].sort((a, b) => a - b)])), { skippedUids, fallbackProcesses, requiresPrivate, otherHuman });
  if ((options.platform ?? process.platform)==='linux') Object.defineProperty(result,'linux',{value:true});
  return result;
}


export type RetireOpenFile = { pid: number; fd: string; path: string; dev?: string; ino?: string; kind?: "directory" | "unknown"; deleted?: boolean };
export type RetireProcessScan = { rows: readonly RetireOpenFile[]; processes: readonly RetireProcess[]; observed: readonly number[]; uid: number; platform?:'darwin'|'linux';humanUidMin?:number; lockFallback?:boolean; unknown?:boolean };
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

export function parseRetireLsof(output: string|Buffer): RetireOpenFile[] {
  const rawOutput=Buffer.isBuffer(output)?output:Buffer.from(output,'utf8');
  if (!rawOutput.length || !/\0\n*$/.test(rawOutput.toString('latin1'))) throw Error("holder-output-invalid");
  const result: RetireOpenFile[] = [];
  let pid: number | undefined, fd: string | undefined, type: string | undefined, name: string | undefined, dev: string | undefined, ino: string | undefined, hasCwd = false;
  const finish = () => {
    if (fd === undefined) return;
    if (pid === undefined) throw Error("holder-output-invalid");
    if (pid > 0 && (fd === "cwd" || fd === "mem" || /^[0-9]+[rwu]?$/.test(fd))) {
      if (!type) {
        if (fd === "cwd" && name) throw Error("holder-output-invalid");
        if (name && isAbsolute(name)) {
          if (dev && ino && /^0x[0-9a-f]+$/i.test(dev) && /^[0-9]+$/.test(ino)) {
            result.push({ pid, fd, path: name, dev: String(BigInt(dev)), ino: String(BigInt(ino)) });
          } else result.push({ pid, fd, path: name, kind: "unknown" });
        }
        fd = type = name = dev = ino = undefined;
        return;
      }
      if (fd === "cwd" || type === "REG" || type === "DIR") {
        if (!name || !isAbsolute(name) || /[\u0000-\u001f\u007f]/.test(name)) throw Error("holder-output-invalid");
        if (fd === "cwd") {
          if (type !== "DIR" || hasCwd) throw Error("holder-output-invalid");
          hasCwd = true;
          if (name.endsWith(" (deleted)")) {
            let named:ReturnType<typeof lstatSync>|undefined;
            try { named=lstatSync(name); } catch (error) {if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw Error("holder-unavailable");}
            if (named && (!dev || !ino)) throw Error("holder-unavailable");
            const deleted=!named || String(named.dev)!==String(BigInt(dev!)) || String(named.ino)!==ino;
            result.push({ pid, fd, path: name, deleted });
          } else result.push({ pid, fd, path: name });
        }
        else if (type === "REG") {
          if (!dev || !ino || !/^0x[0-9a-f]+$/i.test(dev) || !/^[0-9]+$/.test(ino)) throw Error("holder-output-invalid");
          result.push({ pid, fd, path: name, dev: String(BigInt(dev)), ino: String(BigInt(ino)) });
        } else if (type === "DIR") result.push({ pid, fd, path: name, kind: "directory" });
      }
    }
    fd = type = name = dev = ino = undefined;
  };
  for (const raw of rawOutput.toString('latin1').split("\0")) {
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
      name = decodeLsofName(Buffer.from(field.slice(1),'latin1'));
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


/** Scan same-user processes completely; report other users under the UID trust policy. */
export function productionAllHolders(paths:readonly string[],options:{platform?:NodeJS.Platform;procRoot?:string;loginDefs?:string}={}):HolderScan {
  const platform=options.platform ?? process.platform;
  if (platform==='linux') return productionHolders(paths,{...options,platform,allProcesses:true});
  if (platform!=='darwin') throw Error('holder-scan-unsupported');
  const ps=(pids?:readonly number[])=>{
    const args=pids ? ['-p',pids.join(','),'-o','pid=,uid=,stat=,lstart='] : ['-axo','pid=,uid=,stat=,lstart='];
    const result=spawnSync('/bin/ps',args,{encoding:'utf8',maxBuffer:16*1024*1024,env:{PATH:'/usr/bin:/bin',LC_ALL:'C',TZ:'UTC'}});
    if (result.error || result.signal || result.stderr || result.status!==0 && !(pids && result.status===1)) throw Error('holder-scan-failed');
    const rows:{pid:number;uid:number;birth:string}[]=[],seen=new Set<number>();
    for (const line of result.stdout.split('\n')) {
      if (!line.trim()) continue;
      const match=/^\s*(\d+)\s+(\S+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*$/.exec(line);
      if (!match) throw Error('holder-scan-failed');
      const text=match[2];
      if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
        const bytes = Buffer.from(text, "utf8"), sample = bytes.subarray(0, 120).toString("utf8").replace(/[^0-9+-]/g, "");
        throw new Error(`holder-scan-invalid:uid=${sample}:bytes=${bytes.length}`);
      }
      const pid=Number(match[1]),uid=Number(text);
      if (!Number.isSafeInteger(pid) || seen.has(pid) || pids && !pids.includes(pid)) throw Error('holder-scan-failed');
      seen.add(pid);if (pid>0 && pid!==result.pid && !/^Z[A-Za-z+<>]*$/.test(match[3])) rows.push({pid,uid,birth:match[4].replace(/\s+/g,' ')});
    }
    if (!pids && !rows.length) throw Error('holder-scan-failed');
    return rows;
  };
  const uid=process.getuid?.();
  if (uid===undefined) throw Error('holder-scan-failed');
  const started=Date.now(),before=ps();
  const result=spawnSync('/usr/sbin/lsof',['-nP','-u',String(uid),'-F0pftnDi'],{maxBuffer:64*1024*1024,env:{PATH:'/usr/bin:/bin',LC_ALL:'C',HOME:'/dev/null'}});
  if (result.error || result.signal || result.status!==0 || result.stderr.length || !result.stdout.length) throw Error('holder-scan-failed');
  const parseFields=(output:Buffer)=>{
    if (!/\0\n*$/.test(output.toString('latin1'))) throw Error('holder-scan-failed');
    return output.toString('latin1').split('\0').map(field=>field.replace(/^\n+/,''));
  };
  const fields=parseFields(result.stdout);
  const observed=new Set(fields.filter(field=>/^p[1-9][0-9]*$/.test(field)).map(field=>Number(field.slice(1))));
  const after=ps(), prior=new Map(before.map(row=>[row.pid,row]));
  const late=after.filter(row=>{
    if (row.uid!==uid) return false;
    const birth=Date.parse(`${row.birth} UTC`);
    if (!Number.isFinite(birth)) throw Error('holder-scan-failed');
    const old=prior.get(row.pid);
    return old?.uid!==uid || old.birth!==row.birth || birth>=Math.floor(started/1000)*1000;
  });
  const afterByPid=new Map(after.map(row=>[row.pid,row])), lateIds=new Set(late.map(row=>row.pid));
  const missing=before.filter(row=>row.uid===uid && !lateIds.has(row.pid) && !observed.has(row.pid) && afterByPid.get(row.pid)?.birth===row.birth);
  const unresolved=new Map<number,string>();
  const seenHuman:{uid:number}[]=[...before,...after];
  for (let offset=0;offset<late.length;offset+=128) {
    const batch=late.slice(offset,offset+128), ids=batch.map(row=>row.pid);
    const targeted=spawnSync('/usr/sbin/lsof',['-nP','-w','-a','-u',String(uid),'-p',ids.join(','),'-F0pftnDi'],{maxBuffer:64*1024*1024,env:{PATH:'/usr/bin:/bin',LC_ALL:'C',HOME:'/dev/null'}});
    const failed=!!targeted.error || !!targeted.signal || ![0,1].includes(targeted.status ?? -1) || !!targeted.stderr.length;
    let checked=new Set<number>();
    if (targeted.stdout.length) {
      const extra=parseFields(targeted.stdout);
      checked=new Set(extra.filter(field=>/^p[1-9][0-9]*$/.test(field)).map(field=>Number(field.slice(1))));
      if ([...checked].some(pid=>!ids.includes(pid))) throw Error('holder-scan-failed');
      fields.push(...extra);
    }
    const current=ps(ids), currentByPid=new Map(current.map(row=>[row.pid,row]));
    seenHuman.push(...current);
    for (const row of batch) {
      const now=currentByPid.get(row.pid);
      if (!now) continue;
      if (now.uid!==uid || now.birth!==row.birth) unresolved.set(row.pid,'target-birth-changed');
      else if (failed || !checked.has(row.pid)) unresolved.set(row.pid,failed?'target-lsof-error':'target-missing-lsof');
    }
  }
  const skippedUids:Record<string,number>={};
  for (const row of after) if (row.uid!==uid) skippedUids[row.uid]=(skippedUids[row.uid] ?? 0)+1;
  const otherHuman=seenHuman.some(row=>row.uid!==uid && row.uid>=501);
  const files=[...new Set(paths)], wanted=new Set(files), identities=new Map<string,string[]>();
  for (const file of files) {
    const info=lstatSync(file,{bigint:true});if (!info.isFile() || info.isSymbolicLink()) throw Error('holder-scan-failed');
    const key=`${info.dev}:${info.ino}`;identities.set(key,[...(identities.get(key) ?? []),file]);
  }
  const found=new Map<string,Set<number>>(), incomplete=new Map<number,Set<string>>();
  const markIncomplete=(pid:number,reason:string)=>{const reasons=incomplete.get(pid) ?? new Set<string>();reasons.add(reason);incomplete.set(pid,reasons);};
  for (const [pid,reason] of unresolved) markIncomplete(pid,reason);
  for (const row of missing) markIncomplete(row.pid,'missing-lsof');
  let pid=0,fd:string|undefined,type:string|undefined,name:string|undefined,dev:string|undefined,ino:string|undefined;
  const finish=()=>{
    if (fd===undefined) return;
    if (!pid) throw Error('holder-scan-failed');
    if (!type && !name && dev===undefined && ino===undefined && fd!=='NOFD') {fd=type=name=dev=ino=undefined;return;}
    let decoded:string|undefined;
    if (name!==undefined) try {decoded=decodeLsofName(Buffer.from(name,'latin1'));} catch {markIncomplete(pid,'invalid-name');}
    const validDev=dev===undefined || /^0x[0-9a-f]+$/i.test(dev), validIno=ino===undefined || /^[0-9]+$/.test(ino);
    if (!validDev || !validIno) markIncomplete(pid,'invalid-identity');
    const key=validDev && validIno && dev!==undefined && ino!==undefined?`${BigInt(dev)}:${BigInt(ino)}`:undefined;
    const matches=new Set([...(decoded && wanted.has(decoded)?[decoded]:[]),...(key?identities.get(key) ?? []:[])]);
    for (const file of matches) {const pids=found.get(file) ?? new Set<number>();pids.add(pid);found.set(file,pids);}
    if (fd==='NOFD') markIncomplete(pid,'no-fd');
    if (type==='REG' && !decoded && !key) markIncomplete(pid,'unnamed-regular');
    fd=type=name=dev=ino=undefined;
  };
  for (const field of fields) {
    if (!field) continue;
    const value=field.slice(1);
    if (field.startsWith('p')) {finish();if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('holder-scan-failed');pid=Number(value);}
    else if (field.startsWith('f')) {finish();if (!pid || !value) throw Error('holder-scan-failed');fd=value;}
    else if (fd===undefined) throw Error('holder-scan-failed');
    else if (field.startsWith('t') && type===undefined && value) type=value;
    else if (field.startsWith('n') && name===undefined) name=value;
    else if (field.startsWith('D') && dev===undefined && value) dev=value;
    else if (field.startsWith('i') && ino===undefined && value) ino=value;
    else throw Error('holder-scan-failed');
  }
  finish();
  if (incomplete.size) {
    const details=[...incomplete].map(([id,reasons])=>{
      const command=spawnSync('/bin/ps',['-p',String(id),'-o','ucomm='],{encoding:'utf8',maxBuffer:4096,env:{PATH:'/usr/bin:/bin',LC_ALL:'C'}});
      const text=!command.error && command.status===0 && !command.signal ? command.stdout.trim() : '';
      const comm=text && !/[\u0000-\u001f\u007f]/.test(text) ? basename(text).slice(0,128) : 'unknown';
      return `${id}:${comm}:${[...reasons].sort().join('+')}`;
    }).join(',');
    console.error(`holder-scan-incomplete:pid:comm:reason=${details}`);
    if (!found.size) throw Error(`holder-scan-failed:pid:comm:reason=${details}`);
  }
  return Object.assign(new Map([...found].map(([file,pids])=>[file,[...pids].sort((a,b)=>a-b)])),{fallbackProcesses:incomplete.size,skippedUids,otherHuman,requiresPrivate:otherHuman});
}

function nonSpiderCommand(dir:string):boolean {
  try {
    const data=readFileSync(join(dir,'cmdline'));
    if (!data.length || data.length>1024*1024) return false;
    const args=new TextDecoder('utf-8',{fatal:true}).decode(data).split('\0').filter(Boolean);
    if (!args.length || args.some(arg=>/[\u0000-\u001f\u007f]/.test(arg))) return false;
    const comm=readFileSync(join(dir,'comm'),'utf8').trim();
    if (!comm || comm.length>256 || /[\u0000-\u001f\u007f]/.test(comm)) return false;
    let executable='';
    try {executable=readlinkSync(join(dir,'exe'));}
    catch (error) {if (!['ENOENT','ESRCH','EACCES','EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;}
    return ![...args,comm,executable].some(arg=>/spider|deploy|(^|[^a-z0-9])pi([^a-z0-9]|$)/i.test(arg));
  } catch {return false;}
}

/** Linux supplemental cwd and candidate-transcript scan; file holders use productionHolders. */
export function linuxRetireScan(proc:string,sessionIds:readonly string[],transcriptPaths:readonly {sessionId:string;path:string}[],loginDefs?:string):RetireProcessScan {
  const uid=process.getuid?.();
  if (uid===undefined) throw Error("holder-unavailable");
  let names:string[];
  try { assertVisibleProcMounts(readFileSync(join(proc,"mounts"),"utf8"));names=readdirSync(proc); }
  catch { throw Error("holder-unavailable"); }
  const processes:RetireProcess[]=[], rows:RetireOpenFile[]=[], observed:number[]=[];
  const humanUidMin=linuxUidMin(loginDefs);
  let lockFallback=false, unknown=false;
  const vanished=(error:unknown)=>["ENOENT","ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
  const transcriptInodes=new Set<string>();
  for (const transcript of transcriptPaths) {
    try {const info=statSync(transcript.path,{bigint:true});if (!info.isFile()) throw Error("holder-unavailable");transcriptInodes.add(`${info.dev}:${info.ino}`);}
    catch (error) {if (!vanished(error)) throw Error("holder-unavailable");}
  }
  const denied=(error:unknown)=>["EACCES","EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
  for (const name of names) {
    if (!/^[1-9][0-9]*$/.test(name)) continue;
    const dir=join(proc,name), pid=Number(name);
    let stat:string,status:string;
    try {stat=readFileSync(join(dir,"stat"),"utf8");}
    catch (error) {if (vanished(error)) continue;if (denied(error)) {unknown=true;continue;}throw Error("holder-unavailable");}
    const state=/^\d+ \([\s\S]*\) ([A-Za-z]) /.exec(stat)?.[1];
    if (!state) throw Error("holder-unavailable");
    if (["Z","X","x"].includes(state)) continue;
    try {status=readFileSync(join(dir,"status"),"utf8");}
    catch (error) {if (vanished(error)) continue;if (denied(error)) {unknown=true;continue;}throw Error("holder-unavailable");}
    const match=/^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]*$/m.exec(status);
    if (!match) throw Error("holder-unavailable");
    const uids=match.slice(1).map(Number), real=uids[0];
    if (!uids.every(Number.isSafeInteger) || !Number.isSafeInteger(pid)) throw Error("holder-unavailable");
    processes.push({pid,uid:real});
    if (!uids.includes(uid) && uids.every(value=>value<humanUidMin)) continue;
    let cwd:string|undefined, incomplete=false;
    try {cwd=readlinkSync(join(dir,"cwd"));}
    catch (error) {if (vanished(error)) continue;if (denied(error)) incomplete=true;else throw Error("holder-unavailable");}
    if (cwd!==undefined) {
      if (!isAbsolute(cwd)) throw Error("holder-unavailable");
      if (cwd.endsWith(" (deleted)")) {
        let named:ReturnType<typeof lstatSync>|undefined;
        try {named=lstatSync(cwd);} catch (error) {if (!vanished(error)) throw Error("holder-unavailable");}
        let deleted=true;
        if (named) {
          try {const actual=statSync(join(dir,"cwd"));deleted=actual.dev!==named.dev || actual.ino!==named.ino;}
          catch {throw Error("holder-unavailable");}
        }
        rows.push({pid,fd:"cwd",path:cwd,deleted});
      } else rows.push({pid,fd:"cwd",path:cwd});
      observed.push(pid);
    }
    let fds:string[]=[];
    if (uids.includes(uid) || sessionIds.length || transcriptPaths.length) try {fds=readdirSync(join(dir,"fd"));}
    catch (error) {
      if (vanished(error)) continue;
      if (denied(error)) incomplete=true;
      else throw Error("holder-unavailable");
    }
    for (const fd of fds) {
      if (!/^[0-9]+$/.test(fd)) continue;
      let file:string;
      try {file=readlinkSync(join(dir,"fd",fd));}
      catch (error) {
        if (vanished(error)) continue;
        if (denied(error)) {incomplete=true;continue;}
        throw Error("holder-unavailable");
      }
      const plain=file.replace(/ \(deleted\)$/,"");
      const named=sessionIds.some(id=>basename(plain).endsWith(`_${id}.jsonl`)) || transcriptPaths.some(row=>row.path===plain);
      if (!named && !transcriptInodes.size) continue;
      try {
        const identity=statSync(join(dir,"fd",fd),{bigint:true});
        if (!named && (!identity.isFile() || !transcriptInodes.has(`${identity.dev}:${identity.ino}`))) continue;
        if (file!==plain || !isAbsolute(file) || !identity.isFile()) throw Error("holder-unavailable");
        rows.push({pid,fd,path:file,dev:String(identity.dev),ino:String(identity.ino)});
      } catch (error) {if (vanished(error)) continue;if (denied(error)) {incomplete=true;continue;}throw Error("holder-unavailable");}
    }
    if (incomplete) {
      // A non-Pi same-UID process can hold an unlocked descriptor that locks miss.
      // Deploy stops Pi/Spider writers and descendants first; SQLite writes lock.
      // Settlement rehashes the main file and stops on main-changed, holds changed
      // sidecars, and inventory rechecks its sources.
      lockFallback=true;
      if (cwd===undefined) observed.push(pid);
      if (uids.includes(uid) && !nonSpiderCommand(dir)) unknown=true;
    }
  }
  return {rows,processes,observed,uid,platform:'linux',humanUidMin,lockFallback,unknown};
}

const executeHolder = promisify(execFile);
export async function localRetireScan(_candidates?:readonly string[],_dbPaths?:readonly string[],sessionIds:readonly string[]=[],transcriptPaths:readonly {sessionId:string;path:string}[]=[]):Promise<RetireProcessScan> {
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
    const { stdout, stderr } = await executeHolder("/usr/sbin/lsof", [...cacheArgs, "-nP", "-u", String(uid), "-F0pftnDi"], {...options,encoding:'buffer' as const});
    const cwd = await executeHolder("/usr/sbin/lsof", [...cacheArgs, "-nP", "-a", "-d", "cwd", "-u", String(uid), "-F0pftnDi"], {...options,encoding:'buffer' as const});
    if (stderr.length || cwd.stderr.length) throw Error("holder-unavailable");
    const rows = [...parseRetireLsof(stdout).filter(row=>row.fd!=='cwd'),...parseRetireLsof(cwd.stdout)];
    const observed = cwd.stdout.toString('latin1').split("\0").map(field => field.replace(/^\n+/, "")).filter(field => /^p[1-9][0-9]*$/.test(field)).map(field => Number(field.slice(1)));
    return { rows, processes: expected, observed, uid, platform:'darwin',humanUidMin:501 };
}
