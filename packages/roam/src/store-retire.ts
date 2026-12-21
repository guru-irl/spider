import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync, type BigIntStats } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { openSqliteRaw } from "@spider/db-core";
import { inspectIdLock } from "@spider/herdr/sessions/id-lock";
import type Database from "better-sqlite3";
import { artifactPath, canonicalJson, strictFleetJson, type Site } from "./deploy-wire";
import { deployEnrolled, readAdmission } from "./deploy-admission";
import { withMaintenanceLock } from "./maintenance";
import { disposableTables, validDisposablePrefixes, type DisposableTable, type RetireScope } from "./deploy-cut-approval";
import { retirementCounts, withinDisposable, validateDisposable, type DisposableEntry, type DisposableStore } from "./deploy-retirement-inputs";
import { planSettle } from "./store-settle";
import { databaseBytes } from "./ledger-upgrade-inventory";
import { probeLocalProcess } from "./relocate/local";
import { productionHolders, localRetireScan, type HolderScan, type RetireOpenFile, type RetireProcessScan, type RetireProcess } from "./store-holders";
export { parseRetireLsof, parseRetireProcessTable, type RetireOpenFile, type RetireProcess } from "./store-holders";

export type RetireHolderPort = { inspect(sessionIds: readonly string[], dbPaths: readonly string[], candidates?: readonly string[], transcriptPaths?: readonly {sessionId:string;path:string}[]): Promise<{ sessions: readonly string[]; cwds: readonly string[]; heldPaths?: readonly string[]; otherHuman?: boolean; cwdUnknown?: boolean; trustedUids?: Readonly<Record<string, number>>; otherUids?: Readonly<Record<string, number>>; unknownPaths?: readonly string[]; sidecarAliases?: readonly string[] }> };
type RetireScan = { rows: readonly RetireOpenFile[]; trustedUids: Readonly<Record<string, number>>; otherUids: Readonly<Record<string, number>>; cwdUnknown?:boolean; unknown?:boolean; unknownPaths?: readonly string[]; sidecarAliases?: readonly string[] };
export type RetireHolderSources = { scan(candidates?: readonly string[], dbPaths?: readonly string[], sessionIds?:readonly string[], transcriptPaths?:readonly {sessionId:string;path:string}[]): Promise<readonly RetireOpenFile[] | RetireProcessScan>; birth(pid: number): Promise<string | null>; probe?(pid: number): Promise<"live" | "absent" | "unknown">; holders?(paths:readonly string[]):HolderScan };
function inspectStoreAccess(file: string, uid: number, requirePrivate: boolean): { unknown: boolean; alias: boolean } {
  try {
    const dir = dirname(file), base = basename(file), names = readdirSync(dir), folded = foldPath(base);
    const sidecars = names.filter(name => {
      const value = foldPath(name);
      return value === `${folded}-wal` || value === `${folded}-shm` || value === `${folded}-journal` || value.startsWith(`${folded}-mj`);
    });
    const exactNames = [`${base}-wal`, `${base}-shm`, `${base}-journal`, ...sidecars.filter(name => foldPath(name).startsWith(`${folded}-mj`)).map(name => `${base}-mj${name.slice(name.toLowerCase().lastIndexOf("-mj") + 3)}`)];
    let alias = false, unknown = false;
    for (const name of new Set(exactNames)) {
      try {
        lstatSync(join(dir, name));
        if (!names.includes(name)) alias = true;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    if (requirePrivate) {
      let present=false;
      for (const item of [file, ...sidecars.map(name => join(dir, name))]) {
        try {
          const st = lstatSync(item);present=true;
          if (!st.isFile() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o7777) !== 0o600) unknown = true;
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      if (present) {
        const parent=lstatSync(dir);
        if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid!==uid || (parent.mode & 0o7777)!==0o700 || realpathSync(dir)!==dir) unknown=true;
      }
    }
    return { unknown, alias };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { unknown: false, alias: false };
    return { unknown: true, alias: false };
  }
}
export async function verifyRetireCoverage(expected: readonly RetireProcess[], observed: readonly number[], probe: (pid: number) => Promise<"live" | "absent" | "unknown">, uid: number, dbPaths: readonly string[], enforcePrivate = true,humanUidMin=501): Promise<{ trustedUids: Record<string, number>; otherUids: Record<string, number>; unknownPaths: string[]; sidecarAliases: string[] }> {
  if (!Number.isSafeInteger(humanUidMin) || humanUidMin<1) throw Error('holder-output-invalid');
  const seen = new Set(observed), trustedUids: Record<string, number> = {}, otherUids: Record<string, number> = {};
  for (const row of expected) {
    if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || !Number.isSafeInteger(row.uid) || row.uid < 0) throw Error("holder-output-invalid");
    if (row.uid === uid) {
      if (!seen.has(row.pid) && await probe(row.pid) !== "absent") throw Error("holder-unavailable");
    } else {
      const counts = row.uid < humanUidMin ? trustedUids : otherUids;
      counts[row.uid] = (counts[row.uid] ?? 0) + 1;
    }
  }
  const requirePrivate = enforcePrivate && Object.keys(otherUids).length>0;
  const unknownPaths: string[] = [], sidecarAliases: string[] = [];
  for (const file of new Set(dbPaths)) {
    if (!path(file)) throw Error("holder-path-invalid");
    const status = inspectStoreAccess(file, uid, requirePrivate);
    if (status.unknown) unknownPaths.push(file);
    if (status.alias) sidecarAliases.push(file);
  }
  return { trustedUids, otherUids, unknownPaths, sidecarAliases };
}

function heldFile(row: RetireOpenFile, inspectSession: boolean): { sqlite: boolean; session: string | null } {
  const file = row.path;
  if (typeof row.dev !== "string" || !/^[0-9]+$/.test(row.dev) || typeof row.ino !== "string" || !/^[0-9]+$/.test(row.ino)) throw Error("holder-output-invalid");
  const named = lstatSync(file, { bigint: true });
  if (!named.isFile()) throw Error("holder-unavailable");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.dev !== named.dev || before.ino !== named.ino || String(before.dev) !== row.dev || String(before.ino) !== row.ino) throw Error("holder-drift");
    const buffer = Buffer.alloc(inspectSession ? 16384 : 16), count = readSync(fd, buffer, 0, buffer.length, 0);
    const prefix = buffer.subarray(0, count), after = fstatSync(fd, { bigint: true }), current = lstatSync(file, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
        current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size || current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs) throw Error("holder-drift");
    const sqlite = prefix.length >= 16 && prefix.subarray(0, 16).toString("binary") === "SQLite format 3\0";
    if (!inspectSession || sqlite) return { sqlite, session: null };
    let index = 0;
    while (index < prefix.length && [9, 10, 13, 32].includes(prefix[index])) index++;
    if (prefix[index] !== 123) return { sqlite, session: null };
    const end = prefix.indexOf(10);
    if (end < 0 && count === buffer.length) throw Error("holder-unavailable");
    let header: unknown;
    try { header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(prefix.subarray(0, end < 0 ? count : end))); }
    catch { throw Error("holder-unavailable"); }
    if (!header || typeof header !== "object" || Array.isArray(header)) return { sqlite, session: null };
    const headerRow = header as Record<string, unknown>;
    if (headerRow.type !== "session") return { sqlite, session: null };
    if (typeof headerRow.id !== "string" || !headerRow.id) throw Error("holder-unavailable");
    return { sqlite, session: headerRow.id };
  } finally { closeSync(fd); }
}
export function createRetireHolderPort(sources: RetireHolderSources): RetireHolderPort {
  return { async inspect(sessionIds, dbPaths, candidates, transcriptPaths = []) {
    try {
    if (sessionIds.some(id => typeof id !== "string" || !id) || dbPaths.some(file => !path(file)) || candidates?.some(file => !path(file)) || transcriptPaths.some(row=>!sessionIds.includes(row.sessionId) || !path(row.path))) throw Error("holder-path-invalid");
    const wanted = new Set(sessionIds), sensitive = new Map<string,string>(), insensitive = new Map<string,string>(), selectedFiles = new Map<string,string>(), volumes = new Map<number, boolean>(), unknownPaths = new Set<string>(), sidecarAliases = new Set<string>();
    const matchingCandidate = (value: string) => {
      if (!candidates) return value;
      const target = foldPath(value);
      return candidates.filter(candidate => {
        const base = foldPath(candidate);
        return inside(base, target) || target.startsWith(`${base} (`) || ["-wal", "-shm", "-journal"].some(suffix => target === base + suffix) || target.startsWith(`${base}-mj`);
      }).sort((a, b) => b.length - a.length)[0];
    };
    const markUnknown = (value: string) => { const candidate = matchingCandidate(value); if (candidate) unknownPaths.add(candidate); };
    for (const file of dbPaths) {
      let extras:string[]=[];
      try { extras=readdirSync(dirname(file)).filter(name=>name.startsWith(`${basename(file)}-mj`)).map(name=>join(dirname(file),name)); }
      catch (error) { if (["EPERM","EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) markUnknown(file); else if ((error as NodeJS.ErrnoException).code!=="ENOENT") throw error; }
      for (const candidateFile of [file,`${file}-wal`,`${file}-shm`,`${file}-journal`,...extras]) {
      try {
        const candidate = canonicalCandidate(candidateFile), dev = lstatSync(candidate.ancestor).dev;
        if (!volumes.has(dev)) volumes.set(dev, caseInsensitiveVolume(candidate.ancestor));
        selectedFiles.set(candidate.canonical,file);
        if (volumes.get(dev)) insensitive.set(foldPath(candidate.canonical),file); else sensitive.set(candidate.canonical,file);
      } catch (error) {
        if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) { markUnknown(file); continue; }
        throw error;
      }
      }
    }
    const located = () => transcriptPaths.map(item=>{
      try {
        const info=statSync(item.path,{bigint:true});
        if (!info.isFile()) throw Error("holder-unavailable");
        return {...item,dev:String(info.dev),ino:String(info.ino)};
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code==="ENOENT") return {...item,dev:null,ino:null};
        throw error;
      }
    });
    const locations=located();
    const select = (rows: readonly RetireOpenFile[]) => {
      const cwd = new Map<number, { path: string; deleted: boolean }>(), matches: Array<{ pid: number; fd: string; path: string; session: string | null; database: string | null }> = [];
      for (const row of rows) {
        if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || typeof row.fd !== "string" || typeof row.path !== "string") throw Error("holder-output-invalid");
        if (row.fd === "cwd") {
          const marker=row.path.endsWith(" (deleted)");
          const deleted=marker && (row.deleted ?? !lstatSync(row.path,{throwIfNoEntry:false}));
          const directory = deleted ? row.path.slice(0, -10) : row.path;
          if (!path(directory) || cwd.has(row.pid)) throw Error("holder-unavailable");
          cwd.set(row.pid, { path: directory, deleted });
        }
      }
      const candidateRelations = candidates?.flatMap(candidate => {
        try { return [pathRelations(candidate)]; }
        catch (error) {
          if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) { markUnknown(candidate); return []; }
          throw error;
        }
      });
      const possiblyRelevant = (value: string) => matchingCandidate(value) !== undefined;
      const relevant = (value: string) => {
        try { return !candidateRelations || candidateRelations.some(candidate => candidate.contains(value)); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? "";
          if (["EPERM", "EACCES"].includes(code)) { markUnknown(value); return false; }
          if (["ENOENT", "ESRCH"].includes(code) && !possiblyRelevant(value)) return false;
          throw error;
        }
      };
      for (const row of rows) {
        if (row.kind === "unknown") { markUnknown(row.path); continue; }
        if (row.kind === "directory" || !(row.fd === "mem" || /^[0-9]+[rwu]?$/.test(row.fd)) || !isAbsolute(row.path)) continue;
        const matchingLocations=locations.filter(item=>item.path===row.path || item.dev!==null && item.dev===row.dev && item.ino===row.ino);
        const sessionCandidate = [...wanted].some(id=>basename(row.path).endsWith(`_${id}.jsonl`)) || matchingLocations.length>0;
        if (!sessionCandidate && !possiblyRelevant(row.path)) continue;
        try {
          if (row.path.endsWith(" (deleted)") || !path(row.path)) throw Error("holder-unavailable");
          const canonical = canonicalCandidate(row.path).canonical;
          const named = sensitive.get(canonical) ?? insensitive.get(foldPath(canonical)) ?? null;
          if (!named && !sessionCandidate) continue;
          const evidence = heldFile(row, sessionCandidate), session = evidence.session;
          const sessions = [...new Set([...matchingLocations.map(item=>item.sessionId), ...(session && wanted.has(session) ? [session] : [])])];
          if (named || sessions.length) {
            if (!sessions.length) matches.push({ ...row, session: null, database: named });
            else for (const id of sessions) matches.push({ ...row, session: id, database: named });
          }
        } catch (error) {
          if (sessionCandidate) throw error;
          if (!possiblyRelevant(row.path)) continue;
          if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) { markUnknown(row.path); continue; }
          throw error;
        }
      }
      const observations = matches.map(row => {
        if (row.database && !cwd.has(row.pid)) throw Error("holder-unavailable");
        return { ...row, cwd: null as string | null };
      });
      for (const [pid, working] of cwd) if (relevant(working.path)) {
        try { observations.push({ pid, fd: "cwd", path: working.path, session: null, database: null,
          cwd: working.deleted ? canonicalCandidate(working.path).canonical : realpathSync(working.path) }); }
        catch (error) {
          if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) { markUnknown(working.path); continue; }
          throw error;
        }
      }
      return observations.sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
    };
    const normalize = async (scan: readonly RetireOpenFile[] | RetireProcessScan): Promise<RetireScan> => {
      if (Array.isArray(scan)) return { rows: scan, trustedUids: {}, otherUids: {} };
      if (!sources.probe) throw Error("holder-unavailable");
      const processScan = scan as RetireProcessScan;
      const coverage = await verifyRetireCoverage(processScan.processes, processScan.observed, sources.probe, processScan.uid, dbPaths, true,processScan.humanUidMin ?? (processScan.platform==='linux'?1000:501));
      return { rows: processScan.rows, ...coverage, cwdUnknown:!!processScan.platform && Object.keys(coverage.otherUids).length>0,
        unknown:processScan.unknown || !!processScan.lockFallback && !sources.holders };
    };
    const shared = (): {heldPaths:string[];otherHuman:boolean;incomplete?:boolean;linux?:boolean} => {
      if (!sources.holders) return {heldPaths:[] as string[],otherHuman:false};
      const files:string[]=[];
      for (const [file,store] of selectedFiles) try { lstatSync(file); files.push(file); }
      catch (error) { const code=(error as NodeJS.ErrnoException).code; if (code==='ENOENT') continue; if (code==='EPERM' || code==='EACCES') {markUnknown(store);continue;} throw error; }
      let scan:HolderScan;
      try {scan=sources.holders(files);}
      catch (error) {
        const partial=(error as {partialHolderPaths?:unknown})?.partialHolderPaths;
        if (!Array.isArray(partial)) throw error;
        const heldPaths=[...new Set(files.filter(file=>partial.includes(file)).map(file=>selectedFiles.get(file)!))].sort();
        if (!heldPaths.length) throw error;
        return {heldPaths,otherHuman:false,incomplete:true,linux:true};
      }
      const heldPaths=[...new Set(files.filter(file=>(scan.get(file)?.length ?? 0)>0).map(file=>selectedFiles.get(file)!))].sort();
      if (scan.fallbackProcesses && !heldPaths.length) throw Error('holder-unknown');
      return {heldPaths,otherHuman:scan.otherHuman ?? false,incomplete:!!scan.fallbackProcesses,linux:scan.linux};
    };
    const firstShared=shared();
    const incompleteHold=(found:typeof firstShared) => ({ sessions:[] as string[], cwds:[] as string[], heldPaths:found.heldPaths,
      otherHuman:found.otherHuman, ...(candidates?.length ? {unknownPaths:[...new Set(candidates)]} : {}) });
    if (firstShared.incomplete) return incompleteHold(firstShared);
    let known=firstShared;
    try {
    let firstRaw:Awaited<ReturnType<RetireHolderSources['scan']>>, firstScan:RetireScan;
    try { firstRaw=await sources.scan(candidates, dbPaths, sessionIds, transcriptPaths); firstScan=await normalize(firstRaw); }
    catch (error) {if (firstShared.heldPaths.length) return incompleteHold(firstShared);throw error;}
    if (firstScan.unknown) {if (firstShared.heldPaths.length) return incompleteHold(firstShared);throw Error('holder-unknown');}
    for (const item of firstScan.unknownPaths ?? []) markUnknown(item);
    for (const item of firstScan.sidecarAliases ?? []) sidecarAliases.add(item);
    const first = select(firstScan.rows), births = new Map<number, string>();
    for (const row of first) if (!births.has(row.pid)) {
      const birth = await sources.birth(row.pid);
      if (!birth) throw Error("holder-unavailable");
      births.set(row.pid, birth);
    }
    let lastRaw:Awaited<ReturnType<RetireHolderSources['scan']>>, lastScan:RetireScan;
    try { lastRaw=await sources.scan(candidates, dbPaths, sessionIds, transcriptPaths); lastScan=await normalize(lastRaw); }
    catch (error) {if (firstShared.heldPaths.length) return incompleteHold(firstShared);throw error;}
    const lastShared=shared();
    known={...lastShared,heldPaths:[...new Set([...firstShared.heldPaths,...lastShared.heldPaths])],
      otherHuman:firstShared.otherHuman || lastShared.otherHuman};
    if (lastShared.incomplete) return incompleteHold(known);
    if (lastScan.unknown) {
      const heldPaths=[...new Set([...firstShared.heldPaths,...lastShared.heldPaths])];
      if (heldPaths.length) return incompleteHold({heldPaths,otherHuman:firstShared.otherHuman || lastShared.otherHuman});
      throw Error('holder-unknown');
    }
    for (const item of lastScan.unknownPaths ?? []) markUnknown(item);
    for (const item of lastScan.sidecarAliases ?? []) sidecarAliases.add(item);
    const last = select(lastScan.rows);
    const projection = (rows:typeof first, scan:RetireScan, sharedScan:typeof firstShared) => ({
      sessions:[...new Set(rows.flatMap(row=>row.session?[row.session]:[]))].sort(),
      cwds:[...new Set(rows.flatMap(row=>row.cwd?[row.cwd]:[]))].sort(),
      heldPaths:[...new Set([...sharedScan.heldPaths,...rows.flatMap(row=>row.database?[row.database]:[])])].sort(),
      otherHuman:sharedScan.otherHuman || Object.keys(scan.otherUids).length>0,
      cwdUnknown:scan.cwdUnknown ?? false,
    });
    const firstView=projection(first,firstScan,firstShared), lastView=projection(last,lastScan,lastShared);
    if (Array.isArray(firstRaw) !== Array.isArray(lastRaw) || canonicalJson(firstView) !== canonicalJson(lastView) || canonicalJson(located())!==canonicalJson(locations)) throw Error("holder-drift");
    for (const [pid, birth] of births) if (await sources.birth(pid) !== birth) throw Error("holder-drift");
    const result = {sessions:firstView.sessions,cwds:firstView.cwds,...(firstView.cwdUnknown?{cwdUnknown:true}:{}),...(firstView.heldPaths.length?{heldPaths:firstView.heldPaths}:{}),
      ...(!Array.isArray(lastRaw) || sources.holders?{otherHuman:firstView.otherHuman}:{})};
    return { ...result, ...(!Array.isArray(lastRaw) ? { trustedUids: lastScan.trustedUids, otherUids: lastScan.otherUids } : {}),
      ...(unknownPaths.size ? { unknownPaths: [...unknownPaths].sort() } : {}), ...(sidecarAliases.size ? { sidecarAliases: [...sidecarAliases].sort() } : {}) };
    } catch(error) {
      if(known.heldPaths.length) return incompleteHold(known);
      throw error;
    }
    } catch (error) {
      if (error instanceof Error && /^holder-[a-z-]+$/.test(error.message)) throw error;
      if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw Error("holder-unknown");
      throw Error("holder-unavailable");
    }
  } };
}
const localRetireHolders = createRetireHolderPort({
  holders:productionHolders,
  scan:localRetireScan,
  async probe(pid) { return (await probeLocalProcess(pid)).kind; },
  async birth(pid) { const state = await probeLocalProcess(pid); return state.kind === "live" && state.startIdentity ? state.startIdentity : null; },
});
export const RETIRE_AUDIT_LIMIT:number=60*1024*1024;
export type RetireAuthorization = {site:Site;run:string;action:string;inputsSha256:string;expectSha256:string;protectSha256:string};
export type RetireOptions = { disposablePrefixes?:readonly string[]; root: string; expectFile: string; protectFile: string; confirm?: string; holders?: RetireHolderPort; authorization?:RetireAuthorization; beforeCommit?:()=>Promise<void> };
type ProjectEntry = { kind: "absent-registration" | "stub-store"; projectKey: string; dbPath: string; realPath: string; rowDigest: string; evidenceDigest?: string } |
  { kind: "legacy-store"; projectKey: string; dbPath: string; realPath: string; rowDigest: string; fileSha256: string; userVersion: number };
type BindingEntry = { kind: "stale-binding" | "orphan-binding"; sessionId: string; worktreeRoot: string; rowDigest: string };
type OriginalEntry = ProjectEntry | BindingEntry;
export type RetireEntry = OriginalEntry | DisposableEntry;
type Row = Record<string, unknown>;
type SavedRow = { id: number; row: Row };
type Table = { columns: string[]; rows: SavedRow[] } | null;
const isBinding = (e: RetireEntry): e is BindingEntry => e.kind === "stale-binding" || e.kind === "orphan-binding";
type CatalogSource = { path: string; dev: string; ino: string; size: number; sha256: string };
type Plan = { version: 1; source: CatalogSource; schema: string; entries: readonly RetireEntry[]; protection: { file: string; sha256: string; paths: string[] };
  observations: unknown[]; catalog: Record<string, string>; removed: Record<string, SavedRow[]> };
export type RetireResult = { digest: string; entries: readonly RetireEntry[]; plan: Plan; audit?: string };

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const digest = (value: unknown) => hash(canonicalJson(value));
const inside = (parent: string, child: string) => {
  const part = relative(parent, child);
  return part === "" || !isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`);
};
function path(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 && isAbsolute(value) && resolve(value) === value && !/[\u0000-\u001f\u007f]/.test(value);
}
function readInput(file: string, limit: number): Buffer {
  return checkedBytes(file,limit,true);
}
function checkedBytes(file: string, limit: number, privateInput:boolean): Buffer {
  if (!path(file) || realpathSync(file) !== file) throw Error("input-invalid");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid?.() ?? -1) ||
        privateInput && (before.mode & 0o077n) !== 0n || before.size > BigInt(limit)) throw Error("input-unsafe");
    const bytes = readFileSync(fd), after = fstatSync(fd, { bigint: true }), current = lstatSync(file, { bigint: true });
    if (BigInt(bytes.length) !== before.size || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs ||
        current.dev !== before.dev || current.ino !== before.ino || current.nlink !== 1n || current.mode !== before.mode || current.uid !== before.uid) throw Error("input-changed");
    return bytes;
  } finally { closeSync(fd); }
}
function expected(file: string,prefixes:readonly string[],sha256?:string): RetireEntry[] {
  const bytes = readInput(file, 4 * 1024 * 1024), input = strictFleetJson(bytes);
  if (sha256!==undefined && hash(bytes)!==sha256) throw Error("input-changed");
  if (!Array.isArray(input) || !input.length || input.length > 10000 || bytes.toString("utf8") !== canonicalJson(input)) throw Error("expect-invalid");
  const entries = input.map((item): RetireEntry => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw Error("expect-invalid");
    const fields = Object.keys(item).sort().join(",");
    const e = item as RetireEntry;
    if (typeof e.rowDigest !== "string" || !/^[a-f0-9]{64}$/.test(e.rowDigest)) throw Error("expect-invalid");
    if (e.kind==="disposable-registration") {validateDisposable(e,prefixes);return e;}
    if (isBinding(e)) {
      if (fields !== "kind,rowDigest,sessionId,worktreeRoot" || typeof e.sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(e.sessionId) || !path(e.worktreeRoot)) throw Error("expect-invalid");
    } else {
      if (e.kind === "legacy-store") {
        if (fields !== "dbPath,fileSha256,kind,projectKey,realPath,rowDigest,userVersion" || typeof e.fileSha256 !== "string" || !/^[a-f0-9]{64}$/.test(e.fileSha256) || !Number.isSafeInteger(e.userVersion) || e.userVersion < 0 || e.userVersion >= 14) throw Error("expect-invalid");
      } else if (!(e.kind === "absent-registration" || e.kind === "stub-store") ||
          fields !== "dbPath,kind,projectKey,realPath,rowDigest" && fields !== "dbPath,evidenceDigest,kind,projectKey,realPath,rowDigest" ||
          e.evidenceDigest !== undefined && (typeof e.evidenceDigest !== "string" || !/^[a-f0-9]{64}$/.test(e.evidenceDigest))) throw Error("expect-invalid");
      if (!path(e.projectKey) || !path(e.realPath) || !path(e.dbPath) || !pathRelations(e.projectKey).overlaps(e.realPath)) throw Error("expect-invalid");
    }
    return e;
  });
  const projects = entries.filter((e): e is ProjectEntry => e.kind!=="disposable-registration" && !isBinding(e)), bindings = entries.filter(isBinding);
  if (new Set(projects.map(e => e.projectKey)).size !== projects.length || new Set(projects.map(e => e.dbPath)).size !== projects.length || new Set(bindings.map(e => e.sessionId)).size !== bindings.length) throw Error("expect-duplicate");
  return entries;
}
function canonicalCandidate(value: string): { canonical: string; ancestor: string } {
  let ancestor = value;
  for (;;) {
    try { lstatSync(ancestor); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw Error("protect-invalid");
      ancestor = parent;
    }
  }
  const real = realpathSync(ancestor);
  return { canonical: resolve(real, relative(ancestor, value)), ancestor: real };
}
function caseInsensitiveVolume(ancestor: string): boolean {
  let current = ancestor;
  for (;;) {
    const parent = dirname(current);
    if (parent === current || lstatSync(current).dev !== lstatSync(parent).dev) return true;
    const name = basename(current), changed = name.replace(/[A-Za-z]/, c => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase());
    if (changed !== name) {
      try {
        const original = lstatSync(current), alternate = lstatSync(join(parent, changed));
        return original.dev === alternate.dev && original.ino === alternate.ino;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    }
    current = parent;
  }
}
const foldPath = (value: string) => value.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD");
const entryPaths = (e: RetireEntry): string[] => e.kind==="disposable-registration" ? e.paths : isBinding(e) ? [e.worktreeRoot] : [e.projectKey, e.realPath, e.dbPath];
function pathRelations(base: string): { contains(value: unknown): boolean; equal(value: unknown): boolean; overlaps(value: unknown): boolean } {
  const candidate = canonicalCandidate(base), insensitive = caseInsensitiveVolume(candidate.ancestor);
  const left = insensitive ? foldPath(candidate.canonical) : candidate.canonical;
  const checked = (value: unknown) => {
    if (value === null || value === undefined) return null;
    if (!path(value)) throw Error("catalog-path-invalid");
    const canonical = canonicalCandidate(value).canonical;
    return insensitive ? foldPath(canonical) : canonical;
  };
  return {
    contains(value) { const other = checked(value); return other !== null && inside(left, other); },
    equal(value) { const other = checked(value); return other !== null && left === other; },
    overlaps(value) { const other = checked(value); return other !== null && (inside(left, other) || inside(other, left)); },
  };
}
function protection(file: string, entries: readonly RetireEntry[], sha256?:string): Plan["protection"] {
  if (!file) throw Error("protect-required");
  const bytes = readInput(file, 4 * 1024 * 1024);
  if (sha256!==undefined && hash(bytes)!==sha256) throw Error("input-changed");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const raw = text.split(/\r?\n/).filter(line => line.trim() && !line.trimStart().startsWith("#"));
  if (raw.some(item => !path(item))) throw Error("protect-invalid");
  const paths = raw.map(canonicalCandidate);
  const candidates = entries.flatMap(entryPaths).map(canonicalCandidate);
  if (candidates.some(item => paths.some(p => {
    const fold = caseInsensitiveVolume(p.ancestor) || caseInsensitiveVolume(item.ancestor);
    const left = fold ? foldPath(p.canonical) : p.canonical, right = fold ? foldPath(item.canonical) : item.canonical;
    return inside(left, right) || inside(right, left);
  }))) throw Error("protected-path");
  return { file, sha256: hash(bytes), paths: [...new Set(paths.map(p => p.canonical))].sort() };
}
function absent(target: string): void {
  try { lstatSync(target); throw Error("path-present"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
function absenceEvidence(target: string): unknown {
  const home = realpathSync(userInfo().homedir), insensitive = caseInsensitiveVolume(home);
  const comparable = (value: string) => insensitive ? foldPath(value) : value;
  if (!inside(comparable(home), comparable(target)) || comparable(target) === comparable(home)) throw Error("path-outside-home");
  absent(target);
  let current = dirname(target);
  while (true) {
    try { lstatSync(current); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; current = dirname(current); }
  }
  const owner = lstatSync(current);
  if (!owner.isDirectory() || owner.isSymbolicLink() || comparable(realpathSync(current)) !== comparable(current) || owner.uid !== process.getuid?.() || (owner.mode & 0o022) !== 0) throw Error("ancestor-unsafe");
  const device = lstatSync(home).dev, chain: Array<{ path: string; dev: number; ino: number; mode: number; uid: number }> = [];
  while (inside(comparable(home), comparable(current))) {
    const st = lstatSync(current);
    if (!st.isDirectory() || st.isSymbolicLink() || st.dev !== device) throw Error("mount-boundary");
    if (st.uid !== process.getuid?.() || (st.mode & 0o022)) throw Error("ancestor-unsafe");
    chain.push({ path: current, dev: st.dev, ino: st.ino, mode: st.mode, uid: st.uid });
    if (comparable(current) === comparable(home)) break;
    current = dirname(current);
  }
  if (comparable(current) !== comparable(home)) throw Error("path-outside-home");
  return chain;
}
function memoryDb(bytes: Buffer, writable = false): Database.Database {
  const copy = Buffer.from(bytes);
  if (copy.length < 100 || copy.subarray(0, 16).toString("binary") !== "SQLite format 3\0") throw Error("database-invalid");
  if (copy[18] === 2 && copy[19] === 2) { copy[18] = 1; copy[19] = 1; }
  else if (copy[18] !== 1 || copy[19] !== 1) throw Error("database-invalid");
  const db = openSqliteRaw(copy, { readonly: !writable });
  try { if (db.pragma("quick_check", { simple: true }) !== "ok") throw Error("database-invalid"); }
  catch (error) { db.close(); throw error; }
  return db;
}
function stubEvidence(root: string, e: Extract<ProjectEntry, { kind: "absent-registration" | "stub-store" }>): { directories: unknown[]; file: unknown; storeKey: string | null } {
  if (pathRelations(join(root, "roam", "stores")).contains(e.dbPath)) throw Error("private-store");
  const directories = [...new Set([e.projectKey, e.realPath])].map(p => {
    const st = lstatSync(p);
    if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(p) !== p || st.uid !== process.getuid?.() || (st.mode & 0o022) !== 0) throw Error("stub-directory-unsafe");
    return { path: p, dev: st.dev, ino: st.ino, mode: st.mode, uid: st.uid };
  });
  const before = lstatSync(e.dbPath), bytes = databaseBytes(e.dbPath, 256 * 1024 * 1024), after = lstatSync(e.dbPath);
  if (before.dev !== after.dev || before.ino !== after.ino || (before.mode & 0o022) !== 0) throw Error("stub-changed");
  const db = memoryDb(bytes);
  let storeKey: string | null = null;
  try {
    const tables = (db.pragma("table_list") as Array<{ schema: string; name: string; type: string }>).filter(t => t.schema === "main");
    const names = new Set(tables.map(t => t.name));
    if (!names.has("sessions") || !names.has("todos")) throw Error("stub-schema-unknown");
    if (names.has("roam_meta")) {
      const meta = db.prepare("SELECT store_key FROM roam_meta LIMIT 2").all() as Array<{ store_key: unknown }>;
      if (meta.length > 1 || meta.some(row => row.store_key !== null && (typeof row.store_key !== "string" || !/^(worktree|repo):.+/.test(row.store_key)))) throw Error("stub-key-invalid");
      storeKey = (meta[0]?.store_key as string | null | undefined) ?? null;
    }
    // Only {content_fts,sessions_fts,todos_fts}_{data,idx,content,docsize,config}
    // may contain housekeeping rows; each corresponding virtual table must be empty.
    const fts = new Set(["content_fts", "sessions_fts", "todos_fts"]);
    for (const { name, type } of tables) {
      if (name.includes("\0")) throw Error("stub-schema-unknown");
      if (name.startsWith("sqlite_") || name === "roam_meta") continue;
      if (type === "shadow" && [...fts].some(base => tables.some(t => t.name === base && t.type === "virtual") &&
          ["data", "idx", "content", "docsize", "config"].some(suffix => name === `${base}_${suffix}`))) continue;
      if (db.prepare(`SELECT 1 FROM "${name.replaceAll('"', '""')}" LIMIT 1`).get()) throw Error(`stub-not-empty:${name}`);
    }
  } finally { db.close(); }
  return { directories, file: { dev: before.dev, ino: before.ino, mode: before.mode, uid: before.uid, size: before.size, sha256: hash(bytes) }, storeKey };
}
function legacyEvidence(root: string, e: Extract<ProjectEntry, { kind: "legacy-store" }>): { dev: string; ino: string; mode: string; uid: string; size: string; sha256: string; userVersion: number; storeKey: string | null; directories: Array<{ path: string; dev: string; ino: string }> } {
  if (pathRelations(join(root, "roam", "stores")).contains(e.dbPath)) throw Error("private-store");
  const directories: Array<{ path: string; dev: string; ino: string }> = [];
  for (const dir of new Set([e.projectKey, e.realPath])) {
    try {
      let info = lstatSync(dir, { bigint: true });
      if (info.isSymbolicLink()) info = lstatSync(realpathSync(dir), { bigint: true });
      if (info.isDirectory()) directories.push({ path: dir, dev: String(info.dev), ino: String(info.ino) });
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const noSidecars = () => {
    const dir = dirname(e.dbPath), insensitive = caseInsensitiveVolume(dir);
    const normalize = (value: string) => insensitive ? foldPath(value) : value;
    const name = normalize(basename(e.dbPath));
    if (readdirSync(dir).some(item => { const candidate = normalize(item); return candidate === `${name}-wal` || candidate === `${name}-shm` || candidate === `${name}-journal` || candidate.startsWith(`${name}-mj`); })) throw Error("sqlite-sidecar");
  };
  noSidecars();
  const before = lstatSync(e.dbPath, { bigint: true }), bytes = databaseBytes(e.dbPath, 256 * 1024 * 1024);
  let storeKey: string | null = null;
  if (hash(bytes) !== e.fileSha256) throw Error("legacy-drift");
  const db = new DatabaseSync(`${pathToFileURL(e.dbPath).href}?mode=ro&immutable=1`, { readOnly: true });
  try {
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version !== e.userVersion || typeof version !== "number" || version >= 14) throw Error("legacy-version");
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw Error("database-invalid");
    const schema = db.prepare("SELECT type FROM sqlite_schema WHERE name=? COLLATE NOCASE AND type IN ('table','view')");
    const meta = schema.get("roam_meta");
    if (meta) {
      if (meta.type !== "table") throw Error("legacy-stream");
      const columns = db.prepare("PRAGMA table_info(roam_meta)").all();
      const hasColumn = (name: string) => columns.some(column => typeof column.name === "string" && column.name.toLowerCase() === name);
      if (!hasColumn("stream_id") || db.prepare("SELECT 1 FROM roam_meta WHERE stream_id IS NOT NULL LIMIT 1").get()) throw Error("legacy-stream");
      if (hasColumn("store_key")) {
        const rows = db.prepare("SELECT store_key FROM roam_meta LIMIT 2").all();
        if (rows.length > 1 || rows.some(row => row.store_key !== null && (typeof row.store_key !== "string" || !/^(worktree|repo):.+/.test(row.store_key)))) throw Error("legacy-key-invalid");
        storeKey = (rows[0]?.store_key as string | null | undefined) ?? null;
      }
    }
    for (const table of ["roam_changes", "roam_versions", "roam_sessions"]) {
      const found = schema.get(table);
      if (found && (found.type !== "table" || db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get())) throw Error("legacy-stream");
    }
  } finally { db.close(); }
  const again = databaseBytes(e.dbPath, 256 * 1024 * 1024), after = lstatSync(e.dbPath, { bigint: true });
  noSidecars();
  if (hash(again) !== e.fileSha256 || before.dev !== after.dev || before.ino !== after.ino || before.mode !== after.mode || before.uid !== after.uid ||
      before.nlink !== after.nlink || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw Error("legacy-changed");
  return { dev: String(before.dev), ino: String(before.ino), mode: String(before.mode), uid: String(before.uid), size: String(before.size), sha256: e.fileSha256, userVersion: e.userVersion, storeKey, directories };
}
const tables = ["projects", "roam_store_links", "roam_folder_associations", "roam_workspace_maps", "roam_repo_maps", "roam_cursors", "session_bindings", "run_routes", "roam_locations", "session_homes", "roam_home_actions"] as const;
function safeValue(v: unknown): unknown {
  if (typeof v === "bigint") { const n = Number(v); if (!Number.isSafeInteger(n)) throw Error("catalog-value-invalid"); return n; }
  if (Buffer.isBuffer(v)) return { blobBase64: v.toString("base64") };
  if (v === null || typeof v === "string" || typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0)) return v;
  throw Error("catalog-value-invalid");
}
function capture(db: Database.Database): Record<string, Table> {
  const found = (db.prepare("SELECT name,type FROM sqlite_schema WHERE type IN ('table','view')").all() as { name: string; type: string }[]);
  const result: Record<string, Table> = {};
  for (const name of tables) {
    const matching = found.filter(row => row.name.toLowerCase() === name);
    if (!matching.length) { result[name] = null; continue; }
    if (matching.length !== 1 || matching[0].type !== "table") throw Error("catalog-schema-incomplete");
    const columns = (db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map(r => r.name);
    const rows = (db.prepare(`SELECT rowid AS __retire_rowid, * FROM "${name}" ORDER BY rowid`).safeIntegers().all() as Row[]).map(raw => {
      const { __retire_rowid, ...other } = raw;
      const id = safeValue(__retire_rowid);
      if (typeof id !== "number") throw Error("catalog-row-invalid");
      return { id, row: Object.fromEntries(Object.entries(other).map(([k, v]) => [k, safeValue(v)])) };
    });
    result[name] = { columns, rows };
  }
  for (const name of ["projects", "session_bindings", "run_routes"]) if (!result[name]) throw Error("catalog-schema-incomplete");
  if (!!result.roam_store_links !== !!result.roam_folder_associations) throw Error("catalog-schema-incomplete");
  const required: Record<string, string[]> = {
    projects: ["project_key", "real_path", "db_path"], session_bindings: ["session_id", "worktree_root"], run_routes: ["session_id", "db_path"],
    roam_store_links: ["store_key", "file", "dev", "ino"], roam_folder_associations: ["path", "dev", "ino", "worktree_key", "repo_key"],
    roam_workspace_maps: ["repo_key", "workspace_id", "path"], roam_repo_maps: ["repo_key", "path"],
    roam_cursors: ["peer_machine", "peer_stream"], roam_locations: ["session_id", "stores_json", "cwd", "file"],
    session_homes: ["session_id"], roam_home_actions: ["session_id"],
  };
  for (const [name, columns] of Object.entries(required)) if (result[name] && columns.some(column => !result[name]!.columns.includes(column))) throw Error("catalog-schema-incomplete");
  for (const name of ["session_bindings", "run_routes", "roam_locations", "session_homes", "roam_home_actions"]) {
    if (result[name]?.rows.some(({ row }) => typeof row.session_id !== "string" || !row.session_id)) throw Error("catalog-liveness-invalid");
  }
  return result;
}
function catalogSnapshot(file: string): { source: CatalogSource; bytes: Buffer; stat: BigIntStats } {
  const before = lstatSync(file, { bigint: true });
  const bytes = databaseBytes(file, 256 * 1024 * 1024), after = lstatSync(file, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw Error("catalog-changed");
  return { source: { path: file, dev: String(before.dev), ino: String(before.ino), size: bytes.length, sha256: hash(bytes) }, bytes, stat: before };
}
export type RetireCounts = RetireScope["counts"];
export type RetireHeld = {entry:RetireEntry;reason:string};
export type RetireSelection = {entries:readonly RetireEntry[];held:readonly RetireHeld[];orphans:readonly BindingEntry[];counts:RetireCounts};
export function retireCounts(entries:readonly RetireEntry[],prefixes:readonly string[]=[]):RetireCounts {
  return retirementCounts(entries,prefixes);
}

const selectionReason = (error:unknown):string => {
  const text=error instanceof Error ? error.message : "";
  const reason=text.split(":")[0];
  return /^[a-z][a-z0-9-]{0,63}$/.test(reason) ? reason : "inspection-unavailable";
};

function checkPrefixes(prefixes:readonly string[]):void {
  if (prefixes.length && (!validDisposablePrefixes(prefixes) || prefixes.some(p=>canonicalCandidate(p).canonical!==p)))
    throw Error("disposable-prefix-invalid");
}

type DisposableRow = {entry:DisposableEntry;saved:SavedRow;keys:string[];files:string[];session?:string};
const identityKey=(dev:unknown,ino:unknown)=>`identity:${process.platform==="darwin"?"":dev}:${ino}`;
function registration(table:DisposableTable,saved:SavedRow):DisposableRow {
  const {row,id}=saved, keys:string[]=[], files:string[]=[], paths:string[]=[];
  const add=(p:unknown)=>{if (!path(p)) throw Error("catalog-path-invalid");paths.push(p);return p;};
  const key=(value:unknown)=>{if (typeof value!=="string" || !value) throw Error("catalog-key-invalid");return value;};
  let session:string|undefined;
  switch(table) {
    case "projects": {
      const project=add(row.project_key),real=add(row.real_path),file=add(row.db_path);
      files.push(file);
      if (file===join(project,".spider","project.db") && row.git_common_dir==null && real===project)
        files.push(join(project,".spider","repo.db"));
      break;
    }
    case "session_bindings":
      files.push(join(add(row.worktree_root),".spider","project.db"));session=key(row.session_id);break;
    case "run_routes": files.push(add(row.db_path));session=key(row.session_id);break;
    case "roam_store_links": files.push(add(row.file));keys.push(key(row.store_key));break;
    case "roam_folder_associations": add(row.path);keys.push(key(row.worktree_key),key(row.repo_key));break;
    case "roam_workspace_maps":
      files.push(join(add(row.path),".spider","project.db"));
      keys.push(`worktree:${key(row.repo_key)}:${key(row.workspace_id)}`);break;
    case "roam_repo_maps": add(row.path);keys.push(`repo:${key(row.repo_key)}`);break;
  }
  if (table==="roam_store_links" || table==="roam_folder_associations") keys.push(identityKey(row.dev,row.ino));
  if (session) keys.push(`session:${session}`);
  return {entry:{kind:"disposable-registration",id,table,rowDigest:digest(row),paths:[...new Set(paths)],stores:[]},saved,keys,files,session};
}

function coldCounts(file:string):{store:DisposableStore;key?:string}|undefined {
  if (!lstatSync(file,{throwIfNoEntry:false})) return;
  // Holders were checked together. A zero-frame WAL leaves the whole image in the main file.
  const check=()=>{
    const [entry]=planSettle([file],{holders:()=>new Map()});
    if (entry.kind==="hold") throw Error(entry.reason);
    return entry.kind;
  };
  const before=check(), bytes=checkedBytes(file,256*1024*1024,false);
  if (before!==check()) throw Error("sidecar-changed");
  const db=memoryDb(bytes);
  try {
    const names=new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as {name:string}[]).map(t=>t.name.toLowerCase()));
    const count=(name:string,where="")=>names.has(name) ? db.prepare(`SELECT count(*) FROM "${name}" ${where}`).pluck().get() as number : 0;
    const counts={openTodos:count("todos","WHERE done=0"),todos:count("todos"),decisions:count("decisions"),runs:count("runs"),sessions:count("sessions")};
    const meta=names.has("roam_meta") && db.prepare("SELECT 1 FROM pragma_table_info('roam_meta') WHERE name='store_key'").get()
      ? db.prepare("SELECT store_key FROM roam_meta WHERE store_key IS NOT NULL LIMIT 2").pluck().all() : [];
    if (meta.length>1 || meta.some(k=>typeof k!=="string" || !k)) throw Error("store-key-invalid");
    return {store:{path:file,sha256:hash(bytes),counts},key:meta[0] as string|undefined};
  } finally { db.close(); }
}

function validateHolders(live:Awaited<ReturnType<RetireHolderPort["inspect"]>>,files:readonly string[],paths:readonly string[]):void {
  if (!live || !Array.isArray(live.sessions) || !Array.isArray(live.cwds) || live.sessions.some(s => typeof s !== "string") || live.cwds.some(c => !path(c)) ||
      [live.trustedUids, live.otherUids].some(counts => counts && Object.entries(counts).some(([id, count]) => !/^(?:0|[1-9][0-9]*)$/.test(id) || !Number.isSafeInteger(count) || count <= 0)) ||
      live.otherHuman !== undefined && typeof live.otherHuman !== 'boolean' || live.cwdUnknown !== undefined && typeof live.cwdUnknown !== 'boolean' ||
      live.heldPaths && (!Array.isArray(live.heldPaths) || live.heldPaths.some(item=>!files.includes(item))) ||
      live.unknownPaths && (!Array.isArray(live.unknownPaths) || live.unknownPaths.some(item => !paths.includes(item))) ||
      live.sidecarAliases && (!Array.isArray(live.sidecarAliases) || live.sidecarAliases.some(item => !files.includes(item)))) throw Error("holder-unavailable");
}

/** A reference, protection or live holder keeps the whole connected registration. */
async function disposableRows(root:string,catalog:Record<string,Table>,prefixes:readonly string[],protect:Plan["protection"],holders:RetireHolderPort) {
  checkPrefixes(prefixes);
  const candidates:DisposableRow[]=[], held:RetireHeld[]=[], selected:DisposableRow[]=[];
  const retained=new Set<string>(), retainedPaths:string[]=[];
  const matches=(file:string)=>withinDisposable(prefixes,file);
  const get=(table:string)=>catalog[table]?.rows ?? [];
  for (const table of disposableTables) for (const saved of get(table)) {
    const item=registration(table,saved), {row}=saved;
    if (item.entry.paths.some(matches)) {
      candidates.push(item);
      if (path(row.git_common_dir) && matches(row.git_common_dir)) item.files.push(join(row.git_common_dir,"spider","repo.db"));
    } else {
      for (const key of item.keys) retained.add(key);
      if (typeof row.repo_key==="string" && (table==="projects" || table==="roam_workspace_maps")) retained.add(`repo:${row.repo_key}`);
      retainedPaths.push(...item.entry.paths,...item.files);
      if (path(row.git_common_dir)) retainedPaths.push(row.git_common_dir);
    }
  }
  if (candidates.length>10000) throw Error("selection-too-large");
  if (!candidates.length) return {selected,held};
  for (const table of ["roam_locations","session_homes","roam_home_actions"]) for (const {row} of get(table)) {
    retained.add(`session:${row.session_id}`);
    if (table!=="roam_locations") continue;
    const keys:unknown=JSON.parse(String(row.stores_json));
    if (!Array.isArray(keys) || keys.some(k=>typeof k!=="string")) throw Error("location-invalid");
    for (const key of keys) retained.add(key);
    for (const p of [row.cwd,row.file]) if (path(p)) retainedPaths.push(p);
  }
  for (const {row} of get("roam_cursors")) {
    if (row.peer_machine!=="" || typeof row.peer_stream!=="string" || !row.peer_stream.startsWith("spider-local:")) continue;
    const start=row.peer_stream.indexOf(":","spider-local:".length);
    if (start<0) throw Error("mapping-invalid");
    const pending:unknown[]=[JSON.parse(row.peer_stream.slice(start+1))];
    while (pending.length) {
      const value=pending.pop();
      if (typeof value==="string") {
        retained.add(value);retained.add(`session:${value}`);
        if (path(value)) retainedPaths.push(value);
      } else if (value && typeof value==="object") for (const [k,v] of Object.entries(value)) pending.push(k,v);
    }
  }
  const unique=(items:string[])=>[...new Set(items)];
  const files=unique(candidates.flatMap(r=>r.files).filter(matches)), sessions=unique(candidates.flatMap(r=>r.session?[r.session]:[]));
  const paths=unique([...candidates.flatMap(r=>r.entry.paths).filter(matches),...files]);
  const live=await holders.inspect(sessions,files,paths);
  validateHolders(live,files,paths);
  const blocked=new Map<DisposableRow,string>(), evidence=new Map<string,ReturnType<typeof coldCounts>>();
  const protectedPaths=protect.paths.map(pathRelations);
  for (const item of candidates) {
    try {
      if (!item.entry.paths.every(matches)) throw Error("shared-registration");
      const itemPaths=[...item.entry.paths,...item.files];
      if (itemPaths.some(p=>live.heldPaths?.includes(p))) throw Error("store-held");
      if (itemPaths.some(p=>live.unknownPaths?.includes(p))) throw Error("holder-unknown");
      if (live.cwdUnknown) throw Error("cwd-unknown");
      for (const p of itemPaths) {
        if (!matches(p) || canonicalCandidate(p).canonical!==p) throw Error("disposable-path-invalid");
        if (protectedPaths.some(protectedPath=>protectedPath.overlaps(p))) throw Error("protected-path");
        const stat=lstatSync(p,{bigint:true,throwIfNoEntry:false});
        if (stat) item.keys.push(identityKey(stat.dev,stat.ino));
        const relation=pathRelations(p);
        if (live.cwds.some(c=>relation.contains(c))) throw Error("live-cwd-protected");
        if (live.unknownPaths?.includes(p)) throw Error("holder-unknown");
        if (live.heldPaths?.includes(p)) throw Error("store-held");
        if (live.sidecarAliases?.includes(p)) throw Error("sidecar-alias");
      }
      if (item.session && (!/^[A-Za-z0-9_-]{1,128}$/.test(item.session) || live.sessions.includes(item.session) ||
          await inspectIdLock(join(root,"herdr"),item.session))) throw Error("binding-live");
      for (const file of unique(item.files)) {
        if (!evidence.has(file)) evidence.set(file,coldCounts(file));
        const found=evidence.get(file);
        if (found) item.entry.stores.push(found.store);
        if (found?.key) item.keys.push(found.key);
      }
    } catch(error) {blocked.set(item,selectionReason(error));}
  }
  // Index only candidate roots. An ordinary parent project does not own every nested checkout.
  const owners=new Map<string,DisposableRow>(), neighbors=new Map<DisposableRow,DisposableRow[]>();
  const connect=(item:DisposableRow,key:string)=>{
    const other=owners.get(key);
    if (!other) owners.set(key,item);
    else if (other!==item) {neighbors.get(item)!.push(other);neighbors.get(other)!.push(item);}
  };
  const ancestors=function*(p:string){for(let dir=p;dirname(dir)!==dir;dir=dirname(dir)) yield `path:${foldPath(dir)}`;};
  for (const item of candidates) {
    neighbors.set(item,[]);
    for (const key of item.keys) {
      if (retained.has(key)) blocked.set(item,"shared-registration");
      connect(item,key);
    }
    for (const p of [...item.entry.paths,...item.files]) connect(item,`path:${foldPath(p)}`);
  }
  for (const item of candidates) for (const p of item.entry.paths) for (const key of ancestors(p)) if (owners.has(key)) connect(item,key);
  for (const p of unique(retainedPaths)) {
    for (const target of new Set([p,canonicalCandidate(p).canonical])) for (const key of ancestors(target)) {
      const owner=owners.get(key);if (owner) blocked.set(owner,"shared-registration");
    }
  }
  const pending=[...blocked.keys()];
  while (pending.length) {
    const item=pending.pop()!;
    for (const other of neighbors.get(item)!) if (!blocked.has(other)) {blocked.set(other,blocked.get(item)!);pending.push(other);}
  }
  for (const item of candidates) {
    const reason=blocked.get(item);
    if (reason) held.push({entry:item.entry,reason});else selected.push(item);
  }
  return {selected,held};
}

/** Inspect a cold catalog without changing it. The caller must hold closed admission. */
export async function selectRetireCandidates(root:string,protectFile:string,holders:RetireHolderPort=localRetireHolders,prefixes:readonly string[]=[]):Promise<RetireSelection> {
  if (!path(root) || realpathSync(root)!==root) throw Error("root-invalid");
  const snapshot=catalogSnapshot(join(root,"spider.db")), db=memoryDb(snapshot.bytes);
  try {
    const data=capture(db), projects=data.projects!.rows, bindings=data.session_bindings!.rows;
    const candidates:OriginalEntry[]=[], held:RetireHeld[]=[], orphans:BindingEntry[]=[];
    const disposable=prefixes.length ? await disposableRows(root,data,prefixes,protection(protectFile,[]),holders) : null;
    if (disposable) held.push(...disposable.held);
    if (projects.length+bindings.length>10000) throw Error("selection-too-large");
    const exists=(value:string)=>lstatSync(value,{throwIfNoEntry:false})!==undefined;
    for (const {row} of projects) {
      if (!path(row.project_key) || !path(row.real_path) || !path(row.db_path)) throw Error("catalog-path-invalid");
      if ([row.project_key,row.real_path,row.db_path].some(p=>withinDisposable(prefixes,p))) continue;
      const base={projectKey:row.project_key,realPath:row.real_path,dbPath:row.db_path,rowDigest:digest(row)};
      if (!exists(base.dbPath)) {
        candidates.push({kind:"absent-registration",...base});continue;
      }
      const stub:Extract<ProjectEntry,{kind:"absent-registration"|"stub-store"}>={kind:"stub-store",...base};
      try { stubEvidence(root,stub); candidates.push(stub); continue; }
      catch { /* A present pre-v14 store may instead be a streamless legacy store. */ }
      try {
        const bytes=databaseBytes(base.dbPath,256*1024*1024), image=memoryDb(bytes);
        let userVersion:unknown;
        try {userVersion=image.pragma("user_version",{simple:true});} finally {image.close();}
        if (typeof userVersion!=="number" || !Number.isSafeInteger(userVersion) || userVersion<0 || userVersion>=14) continue;
        const legacy:Extract<ProjectEntry,{kind:"legacy-store"}>={kind:"legacy-store",...base,fileSha256:hash(bytes),userVersion};
        try {legacyEvidence(root,legacy);candidates.push(legacy);} catch (error) {held.push({entry:legacy,reason:selectionReason(error)});}
      } catch (error) {held.push({entry:stub,reason:selectionReason(error)});}
    }
    for (const {row} of bindings) {
      if (typeof row.session_id!=="string" || !/^[A-Za-z0-9_-]{1,128}$/.test(row.session_id) || !path(row.worktree_root)) throw Error("binding-invalid");
      if (withinDisposable(prefixes,row.worktree_root)) continue;
      const relation=pathRelations(row.worktree_root);
      const registered=projects.some(p=>relation.overlaps(p.row.project_key) || relation.overlaps(p.row.real_path));
      const entry:BindingEntry={kind:registered?"stale-binding":"orphan-binding",sessionId:row.session_id,worktreeRoot:row.worktree_root,rowDigest:digest(row)};
      if (!registered) {orphans.push(entry);held.push({entry,reason:"orphan-binding-review"});}
      else candidates.push(entry);
    }
    const groups:OriginalEntry[][]=[];
    for (const entry of candidates) {
      const roots=(e:OriginalEntry)=>isBinding(e)?[e.worktreeRoot]:[e.projectKey,e.realPath];
      const overlaps=(left:OriginalEntry,right:OriginalEntry)=>roots(left).some(a=>roots(right).some(b=>pathRelations(a).overlaps(b)));
      const matches=groups.filter(group=>group.some(other=>overlaps(entry,other)));
      const combined=[...matches.flat(),entry];
      for (const group of matches) groups.splice(groups.indexOf(group),1);
      groups.push(combined);
    }
    const sessions=candidates.filter(isBinding).map(e=>e.sessionId), dbPaths=candidates.filter((e):e is ProjectEntry=>!isBinding(e)).map(e=>e.dbPath);
    const transcriptPaths=(data.roam_locations?.rows ?? []).filter(({row})=>sessions.includes(String(row.session_id)) && path(row.file))
      .map(({row})=>({sessionId:String(row.session_id),path:String(row.file)}));
    const live:Awaited<ReturnType<RetireHolderPort["inspect"]>>=candidates.length ? await holders.inspect(sessions,dbPaths,candidates.flatMap(entryPaths),transcriptPaths) : {sessions:[],cwds:[]};
    const filtered:RetireHolderPort={async inspect(ids,dbs,paths=[]) { return {
      ...live,sessions:live.sessions.filter(id=>ids.includes(id)),
      ...(live.heldPaths?{heldPaths:live.heldPaths.filter(p=>dbs.includes(p))}:{}),
      ...(live.unknownPaths?{unknownPaths:live.unknownPaths.filter(p=>paths.includes(p))}:{}),
      ...(live.sidecarAliases?{sidecarAliases:live.sidecarAliases.filter(p=>dbs.includes(p))}:{}),
    }; }};
    const selected:RetireEntry[]=[];
    for (const group of groups) {
      try {
        const entries=[...selected,...group], protect=protection(protectFile,entries);
        await plan(root,snapshot.source,entries,protect,db,filtered);
        selected.push(...group);
      } catch (error) { for (const entry of group) held.push({entry,reason:selectionReason(error)}); }
    }
    if (disposable) selected.push(...disposable.selected.map(item=>item.entry));
    if (selected.length>10000) throw Error("selection-too-large");
    if (selected.length) await plan(root,snapshot.source,selected,protection(protectFile,selected),db,holders,prefixes);
    if (canonicalJson(catalogSnapshot(join(root,"spider.db")).source)!==canonicalJson(snapshot.source)) throw Error("catalog-changed");
    return {entries:selected,held,orphans,counts:retireCounts(selected,prefixes)};
  } finally {db.close();}
}

async function plan(root: string, source: CatalogSource, requested: RetireEntry[], protect: Plan["protection"], db: Database.Database, holders: RetireHolderPort, prefixes:readonly string[]=[]): Promise<Plan> {
  const catalog = capture(db), get = (name: string) => catalog[name]?.rows ?? [];
  const disposable=requested.filter(e=>e.kind==="disposable-registration");
  const disposableSelection=prefixes.length ? (await disposableRows(root,catalog,prefixes,protect,holders)).selected : [];
  if (canonicalJson(disposable)!==canonicalJson(disposableSelection.map(item=>item.entry))) throw Error("disposable-drift");
  const entries = requested.filter(e=>e.kind!=="disposable-registration").map((e):OriginalEntry => {
    if (!isBinding(e)) return e;
    const relation = pathRelations(e.worktreeRoot);
    const registered = get("projects").some(r => relation.overlaps(r.row.project_key) || relation.overlaps(r.row.real_path));
    if (e.kind === "orphan-binding" && registered) throw Error("binding-kind-mismatch");
    return { ...e, kind: registered ? "stale-binding" : "orphan-binding" };
  });
  const projectEntries = entries.filter((e): e is ProjectEntry => !isBinding(e)), bindingEntries = entries.filter(isBinding);
  const paths = new Set(projectEntries.flatMap(entryPaths));
  const projectPaths = new Set(projectEntries.flatMap(e => [e.projectKey, e.realPath]));
  const selected = (value: unknown) => typeof value === "string" && paths.has(value);
  const relations = projectEntries.map(e => ({ entry: e, roots: [pathRelations(e.projectKey), pathRelations(e.realPath)], db: pathRelations(e.dbPath) }));
  const inProject = (value: unknown) => relations.some(r => r.roots.some(root => root.contains(value)) || r.db.equal(value));
  const projects = projectEntries.map(e => {
    const matches = get("projects").filter(r => r.row.project_key === e.projectKey);
    const row = matches[0];
    if (matches.length !== 1 || row.row.real_path !== e.realPath || row.row.db_path !== e.dbPath || digest(row.row) !== e.rowDigest) throw Error("catalog-drift");
    return row;
  });
  const dbPaths = get("projects").map(r => r.row.db_path);
  if (dbPaths.some(value => !path(value))) throw Error("catalog-path-invalid");
  const transcriptPaths = get("roam_locations").filter(row=>bindingEntries.some(entry=>entry.sessionId===row.row.session_id) && path(row.row.file))
    .map(row=>({sessionId:String(row.row.session_id),path:String(row.row.file)}));
  const live:Awaited<ReturnType<RetireHolderPort["inspect"]>> = entries.length
    ? await holders.inspect(bindingEntries.map(e => e.sessionId), projectEntries.map(e => e.dbPath), entries.flatMap(entryPaths), transcriptPaths)
    : {sessions:[],cwds:[]};
  validateHolders(live,projectEntries.map(e=>e.dbPath),entries.flatMap(entryPaths));
  if (live.heldPaths?.length) throw Error("store-held");
  if (live.sidecarAliases?.length) throw Error("sidecar-alias");
  if (live.unknownPaths?.length) throw Error("holder-unknown");
  if (live.cwdUnknown && entries.length) throw Error("cwd-unknown");
  const guarded = entries.flatMap(entryPaths).map(pathRelations);
  if (live.cwds.some(cwd => guarded.some(candidate => candidate.contains(cwd)))) throw Error("live-cwd-protected");
  const locked = await Promise.all(bindingEntries.map(async e => {
    try { return await inspectIdLock(join(root, "herdr"), e.sessionId); }
    catch { throw Error("holder-unknown"); }
  }));
  if (get("projects").some(r => !projects.includes(r) && (selected(r.row.project_key) || selected(r.row.real_path) || selected(r.row.db_path)))) throw Error("shared-registration");
  if (get("session_bindings").some(r => !path(r.row.worktree_root))) throw Error("binding-invalid");
  if (get("run_routes").some(r => !path(r.row.db_path))) throw Error("route-invalid");
  const bindings = bindingEntries.map((e, index) => {
    const matches = get("session_bindings").filter(r => r.row.session_id === e.sessionId);
    if (matches.length !== 1 || matches[0].row.worktree_root !== e.worktreeRoot || digest(matches[0].row) !== e.rowDigest) throw Error("catalog-drift");
    const rootRelation = pathRelations(e.worktreeRoot);
    const registered = get("projects").filter(r => rootRelation.overlaps(r.row.project_key) || rootRelation.overlaps(r.row.real_path));
    if (registered.some(r => !projects.includes(r) || projectEntries[projects.indexOf(r)].kind !== "absent-registration")) throw Error("binding-retained-project");
    if ([...get("roam_folder_associations"), ...get("roam_workspace_maps"), ...get("roam_repo_maps")].some(r => rootRelation.overlaps(r.row.path) && !projectPaths.has(String(r.row.path)))) throw Error("binding-retained-map");
    if (locked[index] || live.sessions.includes(e.sessionId) || get("session_homes").some(r => r.row.session_id === e.sessionId) ||
        get("roam_home_actions").some(r => r.row.session_id === e.sessionId) ||
        get("run_routes").some(r => r.row.session_id === e.sessionId)) throw Error("binding-live");
    return matches[0];
  });
  if (bindingEntries.length) {
    const ids = new Set(bindingEntries.map(e => e.sessionId));
    for (const cursor of get("roam_cursors")) {
      const stream = cursor.row.peer_stream;
      if (cursor.row.peer_machine !== "" || typeof stream !== "string" || !stream.startsWith("spider-local:")) continue;
      const separator = stream.indexOf(":", "spider-local:".length);
      if (separator < 0) throw Error("binding-liveness-invalid");
      let record: unknown;
      try { record = JSON.parse(stream.slice(separator + 1)); } catch { throw Error("binding-liveness-invalid"); }
      if (!Array.isArray(record) || record.length !== 2 || typeof record[0] !== "string") throw Error("binding-liveness-invalid");
      const pending: unknown[] = [record]; let visited = 0;
      while (pending.length) {
        if (++visited > 100000) throw Error("binding-liveness-invalid");
        const value = pending.pop();
        if (typeof value === "string" && ids.has(value)) throw Error("binding-live");
        if (Array.isArray(value)) pending.push(...value);
        else if (value && typeof value === "object") pending.push(...Object.keys(value), ...Object.values(value));
      }
    }
  }
  if (get("session_bindings").some(r => !bindings.includes(r) && inProject(r.row.worktree_root))) throw Error("binding-reference");
  if (get("run_routes").some(r => inProject(r.row.db_path))) throw Error("route-reference");
  const folders = get("roam_folder_associations").filter(r => projectPaths.has(String(r.row.path)));
  const workspaces = get("roam_workspace_maps").filter(r => projectPaths.has(String(r.row.path)));
  const repos = get("roam_repo_maps").filter(r => projectPaths.has(String(r.row.path)));
  const repoKeys = new Set(repos.map(r => {
    if (typeof r.row.repo_key !== "string" || !r.row.repo_key) throw Error("repo-map-invalid");
    return `repo:${r.row.repo_key}`;
  }));
  if ([...get("roam_folder_associations").filter(r => !folders.includes(r)), ...get("roam_workspace_maps").filter(r => !workspaces.includes(r)),
       ...get("roam_repo_maps").filter(r => !repos.includes(r))].some(r => inProject(r.row.path))) throw Error("nested-mapping-reference");
  if (get("projects").some(r => !projects.includes(r) && (inProject(r.row.project_key) || inProject(r.row.real_path) || inProject(r.row.db_path)))) throw Error("nested-registration-reference");
  const workKeys = new Set<string>();
  const stubs = new Map(projectEntries.filter((e): e is Exclude<ProjectEntry, { kind: "legacy-store" }> => e.kind === "stub-store").map(e => [e, stubEvidence(root, e)]));
  const legacies = new Map(projectEntries.filter((e): e is Extract<ProjectEntry, { kind: "legacy-store" }> => e.kind === "legacy-store").map(e => [e, legacyEvidence(root, e)]));
  for (const evidence of [...stubs.values(), ...legacies.values()]) {
    if (evidence.storeKey) {
      workKeys.add(evidence.storeKey);
      if (evidence.storeKey.startsWith("repo:")) repoKeys.add(evidence.storeKey);
    }
  }
  for (const r of folders) { if (typeof r.row.worktree_key !== "string") throw Error("association-invalid"); workKeys.add(r.row.worktree_key); }
  for (const r of workspaces) {
    if (typeof r.row.repo_key !== "string" || typeof r.row.workspace_id !== "string") throw Error("workspace-invalid");
    workKeys.add(`worktree:${r.row.repo_key}:${r.row.workspace_id}`);
  }
  const selectedDbPaths = new Set(projectEntries.map(e => e.dbPath));
  const redirectPrefix = "spider-local:mapping-redirect:";
  for (const r of get("roam_cursors")) {
    if (r.row.peer_machine !== "" || typeof r.row.peer_stream !== "string" || !r.row.peer_stream.startsWith(redirectPrefix)) continue;
    let value: unknown;
    try { value = JSON.parse(r.row.peer_stream.slice(redirectPrefix.length)); } catch { throw Error("mapping-invalid"); }
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string" || !path(value[1])) throw Error("mapping-invalid");
    if (selectedDbPaths.has(value[1])) workKeys.add(value[0]);
  }
  const links = get("roam_store_links").filter(r => selected(r.row.file) || typeof r.row.store_key === "string" && workKeys.has(r.row.store_key));
  for (const link of links) {
    if (!projectEntries.some(e => e.dbPath === link.row.file) || typeof link.row.store_key !== "string") throw Error("link-ambiguous");
    workKeys.add(link.row.store_key);
  }
  if (get("roam_store_links").some(r => !links.includes(r) && inProject(r.row.file))) throw Error("nested-link-reference");
  if (get("roam_folder_associations").some(r => !folders.includes(r) && (workKeys.has(String(r.row.worktree_key)) || workKeys.has(String(r.row.repo_key))))) throw Error("shared-link");
  if (get("roam_workspace_maps").some(r => !workspaces.includes(r) && workKeys.has(`worktree:${r.row.repo_key}:${r.row.workspace_id}`)) ||
      get("roam_repo_maps").some(r => !repos.includes(r) && (workKeys.has(`repo:${r.row.repo_key}`) || repoKeys.has(`repo:${r.row.repo_key}`)))) throw Error("shared-map");
  for (const r of repos) {
    const repoKey = String(r.row.repo_key);
    if (get("projects").some(p => !projects.includes(p) && p.row.repo_key === repoKey) ||
        get("roam_workspace_maps").some(w => !workspaces.includes(w) && w.row.repo_key === repoKey) ||
        get("roam_folder_associations").some(f => !folders.includes(f) && f.row.repo_key === `repo:${repoKey}`)) throw Error("shared-repo-map");
  }
  if (get("projects").some(p => !projects.includes(p) && inProject(p.row.git_common_dir))) throw Error("shared-repo-root");
  for (const r of get("roam_locations")) {
    let stores: unknown;
    try { stores = JSON.parse(String(r.row.stores_json)); } catch { throw Error("location-invalid"); }
    if (!Array.isArray(stores) || stores.some(s => typeof s !== "string")) throw Error("location-invalid");
    if (stores.some(s => workKeys.has(s) || repoKeys.has(s)) || inProject(r.row.cwd) || inProject(r.row.file)) throw Error("location-reference");
  }
  const redirects: SavedRow[] = [];
  for (const r of get("roam_cursors")) {
    if (r.row.peer_machine !== "" || typeof r.row.peer_stream !== "string") continue;
    const stream = r.row.peer_stream, redirect = "spider-local:mapping-redirect:", intent = "spider-local:mapping-intent:", managed = "spider-local:relocate-managed:";
    if (stream.startsWith(managed)) {
      let placement: unknown;
      try { placement = JSON.parse(stream.slice(managed.length)); } catch { throw Error("placement-invalid"); }
      if (!Array.isArray(placement) || placement.length !== 2 || typeof placement[0] !== "string" || !placement[1] || typeof placement[1] !== "object" || Array.isArray(placement[1])) throw Error("placement-invalid");
      if (bindingEntries.some(e => e.sessionId === placement[0])) throw Error("binding-live");
      const value = placement[1] as Row;
      if (!Array.isArray(value.stores) || value.stores.some(s => typeof s !== "string")) throw Error("placement-invalid");
      if (value.stores.some(s => workKeys.has(s) || repoKeys.has(s)) || inProject(value.cwd) || inProject(value.file)) throw Error("placement-reference");
      continue;
    }
    if (!stream.startsWith(redirect) && !stream.startsWith(intent)) continue;
    const isRedirect = stream.startsWith(redirect);
    let parsed: unknown;
    try { parsed = JSON.parse(stream.slice((isRedirect ? redirect : intent).length)); } catch { throw Error("mapping-invalid"); }
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string") throw Error("mapping-invalid");
    if (!isRedirect) {
      const value = parsed[1];
      if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("mapping-invalid");
      const target = value as Row;
      if (workKeys.has(parsed[0]) || repoKeys.has(parsed[0]) || workKeys.has(String(target.store_key)) || repoKeys.has(String(target.store_key)) || inProject(target.target_path)) throw Error("mapping-intent-reference");
    } else {
      if (!path(parsed[1])) throw Error("mapping-invalid");
      if (repoKeys.has(parsed[0]) || (workKeys.has(parsed[0]) && !selectedDbPaths.has(parsed[1])) || (inProject(parsed[1]) && !selectedDbPaths.has(parsed[1]))) throw Error("redirect-ambiguous");
      if (selectedDbPaths.has(parsed[1])) redirects.push(r);
    }
  }
  const derivedRepo = (row: Row, conservative = false): string | null => {
    if (!path(row.project_key) || !path(row.db_path)) return null;
    const expected = join(row.project_key, ".spider", "project.db");
    if (row.db_path !== expected && (!conservative || !pathRelations(expected).equal(row.db_path))) return null;
    if (row.git_common_dir !== null && row.git_common_dir !== undefined) {
      if (!path(row.git_common_dir)) throw Error("repo-location-invalid");
      return join(row.git_common_dir, "spider", "repo.db");
    }
    return row.real_path === row.project_key || conservative && pathRelations(row.project_key).equal(row.real_path) ? join(row.project_key, ".spider", "repo.db") : null;
  };
  const privatePair = (row: Row, folderRows: SavedRow[], linkRows: SavedRow[]) => {
    const associated = folderRows.filter(f => f.row.path === row.project_key && typeof row.repo_key === "string" && f.row.repo_key === `repo:${row.repo_key}`);
    if (associated.length !== 1) return false;
    const work = linkRows.filter(l => l.row.store_key === associated[0].row.worktree_key);
    const repo = linkRows.filter(l => l.row.store_key === associated[0].row.repo_key);
    return work.length === 1 && repo.length === 1 && work[0].row.file === row.db_path && work[0].row.storage === "private" && repo[0].row.storage === "private";
  };
  for (const [legacy, evidence] of legacies) {
    const related = [pathRelations(legacy.projectKey), pathRelations(legacy.realPath), pathRelations(legacy.dbPath)], key = evidence.storeKey;
    const validIdentity = (row: Row) => {
      if (typeof row.dev !== "string" || !/^[0-9]+$/.test(row.dev) || typeof row.ino !== "string" || !/^[0-9]+$/.test(row.ino)) throw Error("legacy-link-invalid");
      return { dev: row.dev, ino: row.ino };
    };
    const sameIdentity = (a: { dev: string; ino: string }, b: { dev: string; ino: string }) => a.ino === b.ino && (process.platform === "darwin" || a.dev === b.dev);
    const identityReference = get("roam_store_links").some(({ row }) => sameIdentity(validIdentity(row), evidence)) ||
      get("roam_folder_associations").some(({ row }) => evidence.directories.some(dir => sameIdentity(validIdentity(row), dir)));
    if (identityReference || [...folders, ...workspaces, ...repos].some(r => related.some(p => p.overlaps(r.row.path))) ||
        links.some(r => related.some(p => p.overlaps(r.row.file))) || key && (
          get("roam_store_links").some(r => r.row.store_key === key) ||
          get("roam_folder_associations").some(r => r.row.worktree_key === key || r.row.repo_key === key) ||
          get("roam_workspace_maps").some(r => `worktree:${r.row.repo_key}:${r.row.workspace_id}` === key) ||
          get("roam_repo_maps").some(r => `repo:${r.row.repo_key}` === key)) || redirects.some(r => {
          const parsed = JSON.parse(String(r.row.peer_stream).slice(redirectPrefix.length));
          return key === parsed[0] || related.some(p => p.overlaps(parsed[1]));
        })) throw Error("legacy-reference");
  }
  const observations: unknown[] = projectEntries.map((e, index) => {
    const row = projects[index].row;
    const pair = privatePair(row, get("roam_folder_associations"), get("roam_store_links"));
    // A surviving registration must match the collector's exact discovery rules.
    const repo = pair ? null : derivedRepo(row, true);
    let repoEvidence: unknown = null;
    if (repo) {
      const sameRepo = pathRelations(repo);
      const independent = get("projects").some(p => !projects.includes(p) &&
        !privatePair(p.row, get("roam_folder_associations").filter(f => !folders.includes(f)), get("roam_store_links").filter(l => !links.includes(l))) && sameRepo.equal(derivedRepo(p.row))) ||
        get("roam_store_links").some(l => !links.includes(l) && sameRepo.equal(l.row.file)) ||
        get("roam_cursors").some(r => {
          if (redirects.includes(r) || r.row.peer_machine !== "" || typeof r.row.peer_stream !== "string" || !r.row.peer_stream.startsWith(redirectPrefix)) return false;
          const parsed = JSON.parse(r.row.peer_stream.slice(redirectPrefix.length));
          return Array.isArray(parsed) && sameRepo.equal(parsed[1]);
        });
      if (independent) repoEvidence = { path: repo, independentlyRegistered: true };
      else {
        if (!inProject(repo)) throw Error("repo-registration-unaccounted");
        repoEvidence = { path: repo, absent: absenceEvidence(repo) };
      }
    }
    return e.kind === "absent-registration"
      ? { entry: e, repo: repoEvidence, project: absenceEvidence(e.projectKey), real: absenceEvidence(e.realPath), db: absenceEvidence(e.dbPath) }
      : e.kind === "legacy-store" ? { entry: e, repo: repoEvidence, legacy: legacies.get(e) }
      : { entry: e, repo: repoEvidence, stub: stubs.get(e) };
  });
  const otherHuman=live.otherHuman ?? Object.keys(live.otherUids ?? {}).some(uid=>Number(uid)>=500 && Number(uid)!==process.getuid?.());
  observations.push({holders:{otherHuman,heldPaths:[...(live.heldPaths ?? [])].sort()}});
  for (const binding of bindingEntries) observations.push({ entry: binding, root: absenceEvidence(binding.worktreeRoot),
    liveness: { catalog: ["session_homes", "roam_home_actions", "run_routes", "roam_cursors"], idLock: "absent",
      transcript: transcriptPaths.some(row => row.sessionId === binding.sessionId) ? "no-open-holder" : "transcript-unlocated" } });
  const removed:Record<string,SavedRow[]> = { projects, session_bindings: bindings, roam_store_links: links, roam_folder_associations: folders, roam_workspace_maps: workspaces, roam_repo_maps: repos, roam_cursors: redirects };
  if (prefixes.length) {
    for (const table of disposableTables) for (const row of removed[table] ?? []) {
      if (registration(table,row).entry.paths.some(p=>withinDisposable(prefixes,p))) throw Error("disposable-kind-required");
    }
    for (const {entry,saved} of disposableSelection) (removed[entry.table] ??= []).push(saved);
    observations.push({disposablePrefixes:prefixes});
  }
  const schemaRows = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all() as Row[];
  const targets = new Set(Object.entries(removed).filter(([, rows]) => rows.length).map(([name]) => name));
  if (schemaRows.some(r => r.type === "trigger" && targets.has(String(r.tbl_name).toLowerCase()))) throw Error("catalog-trigger-unsafe");
  for (const table of schemaRows.filter(r => r.type === "table")) {
    const name = String(table.name), quoted = `"${name.replaceAll('"', '""')}"`;
    const foreign = db.prepare(`PRAGMA foreign_key_list(${quoted})`).all() as Array<{ table: string; on_delete: string }>;
    const relevant = foreign.filter(f => targets.has(f.table.toLowerCase()));
    if (!relevant.length) continue;
    if (name.toLowerCase() === "roam_folder_associations" && relevant.every(f => f.table.toLowerCase() === "roam_store_links" && ["NO ACTION", "RESTRICT"].includes(f.on_delete))) continue;
    if (db.prepare(`SELECT 1 FROM ${quoted} LIMIT 1`).get()) throw Error("catalog-foreign-reference");
  }
  return { version: 1, source, schema: digest(schemaRows), entries:[...entries,...disposable], protection: protect, observations,
    catalog: Object.fromEntries(tables.map(name => [name, digest(catalog[name])])), removed };
}
function syncDir(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function writeRetirePlan(file: string, result: RetireResult): void {
  if (!path(file) || Buffer.byteLength(JSON.stringify(file)) > 1024) throw Error("out-invalid");
  const dir = dirname(file), parent = lstatSync(dir);
  if (!parent.isDirectory() || parent.isSymbolicLink() || realpathSync(dir) !== dir ||
      parent.uid !== process.getuid?.() || (parent.mode & 0o077) !== 0) throw Error("out-directory-unsafe");
  let fd: number;
  try { fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw Error("out-exists"); throw error; }
  try {
    const bytes = Buffer.from(canonicalJson(result.plan));
    if (hash(bytes) !== result.digest) throw Error("out-digest-mismatch");
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    const opened = fstatSync(fd, { bigint: true });
    const unchanged = () => {
      const current = lstatSync(file, { bigint: true }), descriptor = fstatSync(fd, { bigint: true }), directory = lstatSync(dir);
      if (!descriptor.isFile() || descriptor.nlink !== 1n || descriptor.uid !== BigInt(process.getuid?.() ?? -1) || (descriptor.mode & 0o7777n) !== 0o600n ||
          descriptor.dev !== opened.dev || descriptor.ino !== opened.ino || descriptor.size !== BigInt(bytes.length) ||
          descriptor.mtimeNs !== opened.mtimeNs || descriptor.ctimeNs !== opened.ctimeNs || current.dev !== descriptor.dev || current.ino !== descriptor.ino ||
          current.mode !== descriptor.mode || current.uid !== descriptor.uid || current.nlink !== 1n || current.size !== descriptor.size ||
          current.mtimeNs !== descriptor.mtimeNs || current.ctimeNs !== descriptor.ctimeNs || directory.dev !== parent.dev || directory.ino !== parent.ino ||
          directory.uid !== parent.uid || directory.mode !== parent.mode || realpathSync(dir) !== dir) throw Error("out-changed");
    };
    const saved = Buffer.alloc(bytes.length);
    let used = 0;
    while (used < saved.length) {
      const count = readSync(fd, saved, used, saved.length - used, used);
      if (!count) throw Error("out-changed");
      used += count;
    }
    if (!saved.equals(bytes)) throw Error("out-changed");
    unchanged();
    syncDir(dir);
    unchanged();
  } finally { closeSync(fd); }
}
type AuditPost = {schema:string;catalog:Record<string,string>};
function audit(root: string, plan: Plan, planDigest: string, state: "prepared" | "rolled-back" = "prepared", prepared?: string, created?: (file: string) => void,
  binding?:RetireAuthorization,post?:AuditPost): string {
  const actionFile=binding && artifactPath(binding.site,binding.run,binding.action,"act","retire-audit.json");
  const parent = join(root, "roam"), dir = actionFile ? dirname(actionFile) : join(parent, "store-retire-audit");
  if (!actionFile) try { mkdirSync(dir, { mode: 0o700 }); syncDir(parent); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || realpathSync(dir) !== dir || st.uid !== process.getuid?.() || (st.mode & 0o7777) !== 0o700) throw Error("audit-directory-unsafe");
  const file = state === "rolled-back" && prepared ? prepared.replace(/\.json$/, ".rolled-back.json") : actionFile ?? join(dir, `${randomUUID()}.json`);
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    created?.(file);
    // A prepared record is not a commit receipt; recovery checks the catalog.
    const bytes = Buffer.from(canonicalJson({ version: 1, state, digest: planDigest, plan, ...(prepared ? { prepared } : {}),
      ...(binding ? {binding:{run:binding.run,action:binding.action,inputsSha256:binding.inputsSha256,expectSha256:binding.expectSha256,protectSha256:binding.protectSha256},post} : {}) }));
    if (binding && bytes.length>RETIRE_AUDIT_LIMIT) throw Error("audit-too-large");
    writeFileSync(fd, bytes);
    const written = fstatSync(fd, { bigint: true });
    const unchanged = () => {
      const current = lstatSync(file, { bigint: true }), opened = fstatSync(fd, { bigint: true }), directory = lstatSync(dir);
      if (!opened.isFile() || opened.nlink !== 1n || opened.uid !== BigInt(process.getuid?.() ?? -1) || (opened.mode & 0o7777n) !== 0o600n ||
          opened.size !== BigInt(bytes.length) || opened.dev !== written.dev || opened.ino !== written.ino || opened.mtimeNs !== written.mtimeNs || opened.ctimeNs !== written.ctimeNs ||
          current.dev !== opened.dev || current.ino !== opened.ino || current.nlink !== 1n || current.mode !== opened.mode || current.uid !== opened.uid ||
          current.size !== opened.size || current.mtimeNs !== opened.mtimeNs || current.ctimeNs !== opened.ctimeNs || directory.dev !== st.dev || directory.ino !== st.ino) throw Error("audit-changed");
    };
    unchanged();
    fsyncSync(fd);
    const saved = Buffer.alloc(bytes.length);
    let used = 0;
    while (used < saved.length) {
      const count = readSync(fd, saved, used, saved.length - used, used);
      if (!count) throw Error("audit-changed");
      used += count;
    }
    if (!saved.equals(bytes)) throw Error("audit-changed");
    unchanged();
    syncDir(dir);
    unchanged();
    return file;
  } finally { closeSync(fd); }
}
function remove(db: Database.Database, p: Plan): void {
  for (const name of ["run_routes", "session_bindings", "roam_folder_associations", "roam_workspace_maps", "roam_repo_maps", "roam_cursors", "roam_store_links", "projects"]) {
    if (!p.removed[name]?.length) continue;
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name=? COLLATE NOCASE LIMIT 1").get(name)) throw Error("catalog-trigger-unsafe");
    const del = db.prepare(`DELETE FROM "${name}" WHERE rowid=?`);
    for (const row of p.removed[name]) if (del.run(row.id).changes !== 1) throw Error("catalog-drift");
  }
}
/** A prepared audit is not a receipt: compare the cold catalog with both states. */
export function verifyRetireAudit(root:string,authorization:RetireAuthorization):"committed"|"not-committed"|"drift" {
  if (!path(root) || realpathSync(root)!==root || authorization.site.root!==root) throw Error("authorization-invalid");
  const file=artifactPath(authorization.site,authorization.run,authorization.action,"act","retire-audit.json"), raw=readInput(file,RETIRE_AUDIT_LIMIT), record:unknown=strictFleetJson(raw);
  if (!record || typeof record!=="object" || Array.isArray(record) || !raw.equals(Buffer.from(canonicalJson(record)))) throw Error("audit-invalid");
  const row=record as {version:unknown;state:unknown;digest:unknown;plan:Plan;binding:unknown;post:AuditPost};
  const expectedBinding={run:authorization.run,action:authorization.action,inputsSha256:authorization.inputsSha256,expectSha256:authorization.expectSha256,protectSha256:authorization.protectSha256};
  if (Object.keys(row).sort().join()!=="binding,digest,plan,post,state,version" || row.version!==1 || row.state!=="prepared" ||
      canonicalJson(row.binding)!==canonicalJson(expectedBinding) || !row.plan || digest(row.plan)!==row.digest ||
      row.plan.source?.path!==join(root,"spider.db") || row.plan.protection?.sha256!==authorization.protectSha256 ||
      !row.post || row.post.schema!==row.plan.schema || !row.post.catalog ||
      canonicalJson(Object.keys(row.post.catalog).sort())!==canonicalJson([...tables].sort()) ||
      Object.values(row.post.catalog).some(value=>typeof value!=="string" || !/^[a-f0-9]{64}$/.test(value))) throw Error("audit-invalid");
  const snapshot=catalogSnapshot(join(root,"spider.db"));
  if (snapshot.source.dev!==row.plan.source.dev || snapshot.source.ino!==row.plan.source.ino) return "drift";
  const db=memoryDb(snapshot.bytes);
  let current:AuditPost;
  try {
    const data=capture(db), schemaRows=db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all() as Row[];
    current={schema:digest(schemaRows),catalog:Object.fromEntries(tables.map(name=>[name,digest(data[name])]))};
  } finally {db.close();}
  const rollbackFile=file.replace(/\.json$/, ".rolled-back.json"), rollback=lstatSync(rollbackFile,{throwIfNoEntry:false});
  if (rollback) {
    const marker=readInput(rollbackFile,RETIRE_AUDIT_LIMIT), expected=Buffer.from(canonicalJson({...row,state:"rolled-back",prepared:file}));
    if (!marker.equals(expected)) throw Error("audit-invalid");
  }
  if (!rollback && canonicalJson(current)===canonicalJson(row.post)) return "committed";
  if (current.schema===row.plan.schema && canonicalJson(current.catalog)===canonicalJson(row.plan.catalog)) return "not-committed";
  return "drift";
}

export function retireStores(options:RetireOptions & {disposablePrefixes?:never}):Promise<RetireResult & {entries:readonly OriginalEntry[]}>;
export function retireStores(options:RetireOptions):Promise<RetireResult>;
export async function retireStores(options: RetireOptions): Promise<RetireResult> {
  const prefixes=[...options.disposablePrefixes ?? []];
  if (!path(options.root) || realpathSync(options.root) !== options.root) throw Error("root-invalid");
  const binding=options.authorization && structuredClone(options.authorization);
  if (binding) {
    if (binding.site.root!==options.root || ![binding.inputsSha256,binding.expectSha256,binding.protectSha256].every(value=>/^[a-f0-9]{64}$/.test(value))) throw Error("authorization-invalid");
    artifactPath(binding.site,binding.run,binding.action,"act","retire-audit.json");
  }
  const entries = expected(options.expectFile,prefixes,binding?.expectSha256), protect = protection(options.protectFile, entries,binding?.protectSha256), file = join(options.root, "spider.db");
  if (options.confirm === undefined) {
    const snapshot = catalogSnapshot(file), db = memoryDb(snapshot.bytes);
    try { const p = await plan(options.root, snapshot.source, entries, protect, db, options.holders ?? localRetireHolders,prefixes); return { entries: p.entries, plan: p, digest: digest(p) }; }
    finally { db.close(); }
  }
  if (!/^[a-f0-9]{64}$/.test(options.confirm)) throw Error("confirm-invalid");
  if (!deployEnrolled(options.root)) throw Error("admission-not-enrolled");
  return withMaintenanceLock(options.root, async () => {
    const closed = await readAdmission(options.root);
    if (closed.state !== "valid" || closed.mode !== "closed" || !closed.run || binding && closed.run!==binding.run) throw Error("admission-not-closed");
    let preparedFile: string | undefined, preparedPlan: Plan | undefined, preparedDigest: string | undefined, preparedPost:AuditPost|undefined;
    // Publish recoverable evidence before a cold census can fail or be interrupted.
    // Simulate the removal in a private in-memory copy, not a catalog transaction.
    if (binding && options.beforeCommit) {
      const snapshot = catalogSnapshot(file), copy = memoryDb(snapshot.bytes, true);
      try {
        copy.pragma("foreign_keys = ON");
        const p = await plan(options.root, snapshot.source, entries, protect, copy, options.holders ?? localRetireHolders,prefixes), currentDigest = digest(p);
        if (currentDigest !== options.confirm) throw Error("plan-drift");
        remove(copy, p);
        const after = capture(copy);
        preparedPost = {schema:p.schema,catalog:Object.fromEntries(tables.map(name=>[name,digest(after[name])]))};
        preparedPlan = p; preparedDigest = currentDigest;
        audit(options.root, p, currentDigest, "prepared", undefined, file => { preparedFile = file; },binding,preparedPost);
      } finally { copy.close(); }
    }
    let db: ReturnType<typeof openSqliteRaw> | undefined;
    let transaction = false, post:AuditPost|undefined;
    try {
      // A cold writer census must not see our own SQLite transaction. Keep
      // admission locked and rebuild the catalog and holder evidence afterwards.
      if (options.beforeCommit) await options.beforeCommit();
      const snapshot = catalogSnapshot(file), before = snapshot.stat;
      db = openSqliteRaw(file, { fileMustExist: true });
      const after = lstatSync(file, { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1n) throw Error("catalog-changed");
      db.pragma("foreign_keys = ON");
      db.exec("BEGIN IMMEDIATE"); transaction = true;
      const locked = lstatSync(file, { bigint: true });
      if (locked.dev !== before.dev || locked.ino !== before.ino || locked.size !== before.size || locked.mtimeNs !== before.mtimeNs || locked.ctimeNs !== before.ctimeNs) throw Error("catalog-changed");
      const size = Number(db.pragma("page_count", { simple: true })) * Number(db.pragma("page_size", { simple: true }));
      if (!Number.isSafeInteger(size) || size !== snapshot.bytes.length) throw Error("catalog-changed");
      const image = db.serialize();
      for (const bytes of [snapshot.bytes, image]) {
        if (bytes[18] === 2 && bytes[19] === 2) { bytes[18] = 1; bytes[19] = 1; }
      }
      if (!image.equals(snapshot.bytes)) throw Error("catalog-changed");
      const stillClosed = await readAdmission(options.root);
      if (canonicalJson(stillClosed) !== canonicalJson(closed)) throw Error("admission-changed");
      const currentEntries = expected(options.expectFile,prefixes,binding?.expectSha256), currentProtect = protection(options.protectFile, currentEntries,binding?.protectSha256);
      const p = await plan(options.root, snapshot.source, currentEntries, currentProtect, db, options.holders ?? localRetireHolders,prefixes), currentDigest = digest(p);
      if (currentDigest !== options.confirm) throw Error("plan-drift");
      remove(db, p);
      if (binding) {
        const after=capture(db);
        post={schema:p.schema,catalog:Object.fromEntries(tables.map(name=>[name,digest(after[name])]))};
      }
      let auditFile: string;
      if (preparedFile && binding) {
        const expectedAudit = Buffer.from(canonicalJson({version:1,state:"prepared",digest:currentDigest,plan:p,
          binding:{run:binding.run,action:binding.action,inputsSha256:binding.inputsSha256,expectSha256:binding.expectSha256,protectSha256:binding.protectSha256},post}));
        if (preparedDigest !== currentDigest || canonicalJson(preparedPost) !== canonicalJson(post) || !readInput(preparedFile,RETIRE_AUDIT_LIMIT).equals(expectedAudit)) throw Error("audit-changed");
        auditFile = preparedFile;
      } else {
        preparedPlan = p; preparedDigest = currentDigest;
        auditFile = audit(options.root, p, currentDigest, "prepared", undefined, file => { preparedFile = file; },binding,post);
      }
      if (canonicalJson(await readAdmission(options.root))!==canonicalJson(closed)) throw Error("admission-changed");
      db.exec("COMMIT"); transaction = false;
      return { entries: p.entries, plan: p, digest: currentDigest, audit: auditFile };
    } catch (error) {
      if (transaction) { db!.exec("ROLLBACK"); transaction = false; }
      if (preparedFile && preparedPlan && preparedDigest) {
        try { audit(options.root, preparedPlan, preparedDigest, "rolled-back", preparedFile,undefined,binding,preparedPost ?? post); }
        catch { throw Error("rollback-audit-failed", { cause: error }); }
      }
      throw error;
    } finally {
      if (transaction) db!.exec("ROLLBACK");
      db?.close();
    }
  });
}
