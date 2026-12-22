import { scanPrivateState, UnexplainedPrivateStore } from "./deploy-private-state";
import { userDataDirectory, userDataFile } from "./user-data-integrity";
import { matchApprovedRoots, recheckApprovedRoots, type RootObservation } from "./deploy-site-producers";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { openSqliteRaw } from "@spider/db-core";
import type Database from "better-sqlite3";
import { assertEvidenceBudget, databaseBytes, parseSourceList, type SourceList } from "./ledger-upgrade-inventory";
import { readLocalIdentity } from "./runtime";
import { openDiagnosticSnapshot } from "./diagnostic-snapshot";
import { parsePlacement } from "./relocate/journal";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Site, type Stage, type Request } from "./deploy-wire";
import { verifyRetirementEvidence, type RetirementAuthority } from './deploy-retirement';
import { validDisposablePrefixes, validRetireCounts, type RetireScope } from './deploy-cut-approval';
import { verifyRetirementInputs, withinDisposable } from './deploy-retirement-inputs';
import type { MigrationState } from './fleet-migration';
import type { Digest } from "./fleet-record";
import { formerWriters, requireWriterCoverage, type FormerWriters } from "./deploy-ledger-writers";

// The caller binds this to the approved, independently obtained site scope.
export function checkDiscoveryScope(scope:DiscoveryScope):void {
  if (!scope || !matchApprovedRoots(scope.roots,scope.rootIdentities)) throw Error('snapshot-roots');
  recheckApprovedRoots(scope.rootIdentities);
}
export type DiscoveryScope = {
  rootIdentities: readonly RootObservation[];
  disposablePrefixes?: readonly string[];
  roots: readonly string[];
  formerWriters: readonly {path:string;scope:"worktree"|"repo";project?:string}[];
  transcriptRoots: readonly string[];
  state: readonly string[];
};
export type RetiredInventoryEntry = {kind:'absent-registration';path:string} |
  {kind:'stub-store'|'legacy-store';path:string;dev:string;ino:string;sha256:string};
export type RetiredInventory = {run:string;action:string;auditSha256:string;counts:RetireScope["counts"];entries:RetiredInventoryEntry[]};
/** State must be produced by authenticated migration replay, not reconstructed from request data. */
export type RetirementInventoryProof = {state:MigrationState;request:Request;document:Stage['manifest'];authority:RetirementAuthority;
  claim:Buffer;resultBytes:Buffer;parts:readonly {artifact:Artifact;bytes:Buffer}[];facts:Readonly<Record<string,unknown>>};
export type Inventory = {sources:SourceList;stores:readonly string[];state:readonly string[];replyBytes:number;retired?:RetiredInventory;digest:Digest};
export type SettlementStoreList = {version:1;machine:string;root:string;stores:string[];absent:string[]};
type Scope = "worktree" | "repo";
type Entry = {scope:Scope;owners:Set<string>};
type Row = Record<string,unknown>;
const LIMIT = 100000;
const CATALOG_BYTES = 256 * 1024 * 1024;
const order = (a:string,b:string) => a < b ? -1 : a > b ? 1 : 0;
const hash = (value:string|Buffer):Digest => createHash("sha256").update(value).digest("hex");
function fail():never {throw Error("inventory-incomplete");}
const absolute = (value:unknown):value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 &&
  !/[\u0000-\u001f\u007f]/.test(value) && isAbsolute(value) && resolve(value) === value;
const inside = (root:string,path:string) => {const r = relative(root,path); return !r || !isAbsolute(r) && r !== ".." && !r.startsWith(`..${sep}`);};
function path(value:unknown):string {return absolute(value) ? value : fail();}
function directory(value:string):void {
  const s = lstatSync(value);
  if (!userDataDirectory(s) || realpathSync(value) !== value) fail();
}
function regular(value:string):void {
  const s = lstatSync(value);
  if (!userDataFile(s) || realpathSync(value) !== value) fail();
}
function withSnapshot<T>(file:string, scratchSafe:boolean, fn:(db:Database.Database)=>T):T {
  const names = readdirSync(dirname(file)), name = basename(file);
  if (names.some(n => n === `${name}-journal` || n.startsWith(`${name}-mj`))) fail();
  if (names.includes(`${name}-wal`) || names.includes(`${name}-shm`)) {
    if (!scratchSafe) fail();
    const db = openDiagnosticSnapshot(file);
    if (!db) return fail();
    try {return fn(db.raw);} finally {db.close();}
  }
  const bytes = databaseBytes(file,CATALOG_BYTES);
  if (bytes.length < 100 || bytes.subarray(0,16).toString("binary") !== "SQLite format 3\0") return fail();
  if (bytes[18] === 2 && bytes[19] === 2) {bytes[18] = 1; bytes[19] = 1;}
  else if (bytes[18] !== 1 || bytes[19] !== 1) return fail();
  const db = openSqliteRaw(bytes,{readonly:true});
  try {return fn(db);} finally {db.close();}
}
function rows(db:Database.Database, table:string, columns:string, required = false):Row[] {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) {
    if (required) fail();
    return [];
  }
  const found = db.prepare(`SELECT ${columns} FROM ${table} LIMIT ${LIMIT + 1}`).all() as Row[];
  if (found.length > LIMIT) fail();
  return found;
}
function childEvents(db:Database.Database):Row[] {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='run_events'").get()) return [];
  if (db.prepare("SELECT 1 FROM run_events WHERE type='child_transcript' AND length(CAST(payload AS BLOB)) > 1048576 LIMIT 1").get()) fail();
  const events = db.prepare(`SELECT type,run_id,payload FROM run_events WHERE type='child_transcript' LIMIT ${LIMIT + 1}`).all() as Row[];
  if (events.length > LIMIT) fail();
  return events;
}
function storeScope(value:unknown):Scope {
  if (typeof value === "string" && value.startsWith("worktree:")) return "worktree";
  if (typeof value === "string" && value.startsWith("repo:")) return "repo";
  return fail();
}
function pruneStores(roots:readonly string[],prefixes:readonly string[]=[]) {
  if (!Array.isArray(prefixes) || prefixes.length && !validDisposablePrefixes(prefixes)) fail();
  return (file:string)=>withinDisposable(prefixes,file) || roots.some(root=>{
    if (!inside(root,file)) return false;
    const parts=relative(root,file).split(sep);
    return parts.some((part,i)=>part==='scratch' && (i ? parts[i-1] : basename(root))==='.spider');
  });
}
// Run evidence can contain SQLite backups. Trust only the private deploy
// boundary, and keep its identity stable throughout the discovery walk.
function runEvidenceBoundary(site:Site):{contains:(file:string)=>boolean;overlaps:(file:string)=>boolean;recheck:()=>void} {
  const dirs=[site.root,join(site.root,'roam'),join(site.root,'roam','deploy'),join(site.root,'roam','deploy','runs')];
  const root=dirs[dirs.length-1];
  const present=!!lstatSync(root,{throwIfNoEntry:false});
  const pin=present ? dirs.map(dir=>{
    const st=lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid!==process.getuid?.() || (st.mode & 0o7777)!==0o700 || realpathSync(dir)!==dir) fail();
    return {dev:st.dev,ino:st.ino,mode:st.mode,uid:st.uid};
  }) : [];
  return {
    contains:file=>present && inside(root,file),
    overlaps:file=>present && (inside(root,file) || inside(file,root)),
    recheck:()=>{
      if (!present) {if (lstatSync(root,{throwIfNoEntry:false})) fail();return;}
      dirs.forEach((dir,i)=>{
        const st=lstatSync(dir),before=pin[i];
        if (!st.isDirectory() || st.isSymbolicLink() || st.dev!==before.dev || st.ino!==before.ino || st.mode!==before.mode || st.uid!==before.uid || realpathSync(dir)!==dir) fail();
      });
    },
  };
}
function scan(roots:readonly string[],pruned:(file:string)=>boolean,budget={remaining:LIMIT}):Set<string> {
  const files = new Set<string>(), stack = [...roots].sort(order).reverse();
  while (stack.length) {
    const dir = stack.pop()!;
    if (pruned(dir)) continue;
    directory(dir);
    const before = lstatSync(dir);
    const names = readdirSync(dir).sort(order);
    budget.remaining -= names.length;
    if (budget.remaining < 0) fail();
    for (const name of names) {
      const file = join(dir,name);
      if (pruned(file)) continue;
      const st = lstatSync(file);
      if (st.isSymbolicLink()) fail();
      if (st.isDirectory()) stack.push(file);
      else if (st.isFile()) files.add(file);
      else fail();
    }
    const after = lstatSync(dir);
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) fail();
  }
  return files;
}
// A separate process prevents closing a probe descriptor from releasing SQLite
// locks owned by this process. No file contents or paths are written to stdout.
const headerProbe = `
const fs = require("node:fs");
const files = JSON.parse(fs.readFileSync(0,"utf8"));
const same = (a,b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode &&
  a.uid === b.uid && a.nlink === 1n && b.nlink === 1n && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
for (const file of files) {
  const first = fs.lstatSync(file,{bigint:true});
  if (!first.isFile() || first.nlink !== 1n || (first.mode & 0o7022n) || (process.getuid && first.uid !== BigInt(process.getuid())) || fs.realpathSync(file) !== file) process.exit(2);
  const fd = fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(fd,{bigint:true});
    if (!same(first,before)) process.exit(2);
    const bytes = Buffer.alloc(16); let count = 0;
    while (count < bytes.length && BigInt(count) < before.size) {
      const n = fs.readSync(fd,bytes,count,bytes.length-count,count);
      if (!n) process.exit(2);
      count += n;
    }
    if (!same(before,fs.fstatSync(fd,{bigint:true})) || !same(before,fs.lstatSync(file,{bigint:true})) || fs.realpathSync(file) !== file) process.exit(2);
    if (count === 16 && bytes.toString("binary") === "SQLite format 3\\0") process.exit(1);
  } finally {fs.closeSync(fd);}
}
`;
function rejectUnknownSqlite(files:readonly string[]):void {
  if (!files.length) return;
  const input = JSON.stringify(files);
  if (Buffer.byteLength(input) > 64 * 1024 * 1024) fail();
  const result = spawnSync(process.execPath,["-e",headerProbe],{input,encoding:"utf8",env:{},stdio:["pipe","ignore","ignore"],timeout:30000});
  if (result.error || result.status !== 0 || result.signal) fail();
}
function digestInventory(input:Omit<Inventory,"digest">):Digest {return hash(canonicalJson(input));}
const object=(value:unknown):value is Record<string,unknown>=>!!value && typeof value==='object' && !Array.isArray(value);
const decimal=(value:unknown):string=>{
  if (typeof value==='number' && Number.isSafeInteger(value) && value>=0) return String(value);
  if (typeof value==='string' && /^(0|[1-9][0-9]*)$/.test(value)) return value;
  return fail();
};
/** The supplied replay state must itself come from the authenticated journal reader. */
export function retiredInventoryFromProof(site:Site,proof:RetirementInventoryProof):RetiredInventory|undefined {
  try {
    const {state,request:q,document,authority,claim,resultBytes,parts,facts}=proof;
    const seal=canonicalJson({site,state,q,document,facts});
    if (!state || state.spec.version!==3 || state.spec.retirement!==1 || state.spec.run!==q.run ||
        state.specSha256!==q.specSha256 || hash(canonicalJson(state.spec))!==state.specSha256 ||
        state.spec.workers[site.machine]!==q.workerSha256 || site.machine!==q.target || !state.spec.machines.includes(site.machine) ||
        q.role!=='act' || q.step!=='prepare' || q.verb!=='catalog:retire' || q.ordinal!==13 || !q.inputsSha256 ||
        document.from.run!==q.run || document.from.slot!=='inputs' || document.artifact.sha256!==q.inputsSha256) fail();
    const matches=state.children.filter(c=>c.action===q.action && c.target===site.machine && c.verb==='catalog:retire');
    if (matches.length!==1) fail();
    const child=matches[0], done=child.result;
    if (!done || done.outcome!=='success' || child.parent!==q.parent || child.step!=='prepare' || child.ordinal!==q.ordinal ||
        child.revision!==q.revision || child.intentAt!==q.intentAt || child.nonce!==q.nonce || child.worker!==q.workerSha256 ||
        child.inputsSha256!==q.inputsSha256 || !child.document || child.document.machine!==site.machine ||
        canonicalJson(child.document.ref)!==canonicalJson(document) || done.pin.machine!==site.machine ||
        done.pin.ref.from.run!==q.run || done.pin.ref.from.action!==q.action || done.pin.ref.from.slot!=='act' ||
        done.pin.ref.artifact.name!=='retirement.json' || done.pin.ref.artifact.bytes!==resultBytes.length || done.pin.ref.artifact.sha256!==hash(resultBytes) ||
        done.observation.from.run!==q.run || done.observation.from.action!==q.action || !/^observe-[a-f0-9]{32}$/.test(done.observation.from.slot) ||
        done.observation.artifact.name!=='observation.json' || done.observation.artifact.bytes>1048576) fail();
    const observedBytes=authority.read(state.spec,site.machine,done.observation);
    if (!Buffer.isBuffer(observedBytes) || observedBytes.length!==done.observation.artifact.bytes || hash(observedBytes)!==done.observation.artifact.sha256) fail();
    const observed:unknown=strictFleetJson(observedBytes);
    if (!object(observed) || Object.keys(observed).sort().join(',')!=='boot,facts,request' || typeof observed.boot!=='string' || !observed.boot ||
        !object(observed.request) || observed.request.role!=='observe' || typeof observed.request.nonce!=='string' ||
        observed.request.nonce===q.nonce || done.observation.from.slot!==`observe-${observed.request.nonce.replaceAll('-','')}` ||
        canonicalJson(observed.request)!==canonicalJson({...q,role:'observe',nonce:observed.request.nonce}) ||
        !observedBytes.equals(Buffer.from(canonicalJson(observed)))) fail();
    const {specSha256,...observedFacts}=facts;
    if (specSha256!==q.specSha256 || canonicalJson(observed.facts)!==canonicalJson(observedFacts)) fail();
    const input=verifyRetirementInputs(state.spec,site.machine,document,authority);
    const expectBytes=input.mode==='retire' ? authority.read(state.spec,site.machine,input.expect) : null;
    const result=verifyRetirementEvidence(q,input,expectBytes,claim,resultBytes,parts,facts);
    if (canonicalJson({site,state,q,document,facts})!==seal) fail();
    if (result.mode==='skip') return undefined;
    if (!expectBytes) fail();
    const audit:unknown=strictFleetJson(Buffer.concat(parts.map(part=>part.bytes))), expected:unknown=strictFleetJson(expectBytes);
    if (!object(audit) || !object(audit.plan) || !Array.isArray(audit.plan.observations) || !Array.isArray(expected)) fail();
    const entries:RetiredInventoryEntry[]=[];
    for (const raw of expected) {
      if (object(raw) && raw.kind==='disposable-registration') continue;
      if (!object(raw) || !['absent-registration','stub-store','legacy-store','stale-binding','orphan-binding'].includes(String(raw.kind))) fail();
      if (raw.kind==='stale-binding' || raw.kind==='orphan-binding') continue;
      const file=path(raw.dbPath);
      if (raw.kind==='absent-registration') {entries.push({kind:'absent-registration',path:file});continue;}
      const found=audit.plan.observations.filter(item=>object(item) && object(item.entry) && canonicalJson(item.entry)===canonicalJson(raw));
      if (found.length!==1 || !object(found[0])) fail();
      const detail=raw.kind==='stub-store' ? object(found[0].stub) ? found[0].stub.file : undefined : found[0].legacy;
      if (!object(detail) || typeof detail.sha256!=='string' || !/^[a-f0-9]{64}$/.test(detail.sha256) ||
          raw.kind==='legacy-store' && raw.fileSha256!==detail.sha256) fail();
      entries.push({kind:raw.kind as 'stub-store'|'legacy-store',path:file,dev:decimal(detail.dev),ino:decimal(detail.ino),sha256:detail.sha256});
    }
    entries.sort((a,b)=>order(a.path,b.path));
    if (new Set(entries.map(entry=>entry.path)).size!==entries.length) fail();
    return {run:q.run,action:q.action,auditSha256:result.audit.sha256,counts:result.counts,entries};
  } catch {return fail();}
}

export function verifyRetiredInventoryFiles(retired:RetiredInventory|undefined,covered:(file:string)=>boolean=()=>true):void {
  try {
    for (const entry of retired?.entries ?? []) {
      if (!absolute(entry.path) || !covered(entry.path)) fail();
      const before=lstatSync(entry.path,{bigint:true,throwIfNoEntry:false});
      if (entry.kind==='absent-registration') {if (before) fail();continue;}
      if (!before || !userDataFile(before) || String(before.dev)!==entry.dev || String(before.ino)!==entry.ino || realpathSync(entry.path)!==entry.path) fail();
      const bytes=databaseBytes(entry.path,CATALOG_BYTES),after=lstatSync(entry.path,{bigint:true});
      if (hash(bytes)!==entry.sha256 || before.dev!==after.dev || before.ino!==after.ino || before.mode!==after.mode ||
          before.uid!==after.uid || before.nlink!==after.nlink || before.size!==after.size || before.mtimeNs!==after.mtimeNs || before.ctimeNs!==after.ctimeNs) fail();
    }
  } catch {return fail();}
}

function settlementRoots(site:Site,scope:DiscoveryScope):string[] {
  if (!scope || !Array.isArray(scope.roots) || !scope.roots.length || scope.roots.length>LIMIT) return fail();
  const roots=[...new Set(scope.roots.map(path))].sort(order);
  for (const root of roots) directory(root);
  if (!roots.some(root=>inside(root,path(site.root))) || !roots.some(root=>inside(root,path(site.agentDir)))) return fail();
  directory(site.root);directory(site.agentDir);
  const identity=readLocalIdentity(site.root);
  if (identity.machineId!==site.machine || identity.role!==site.role || identity.discoveryRoots.some(root=>!roots.some(approved=>inside(approved,path(root))))) return fail();
  return roots.filter(root=>!roots.some(other=>other!==root && inside(other,root)));
}

/** Fixed global databases are settled before reading the catalog. */
export function globalSettlementStores(site:Site,scope:DiscoveryScope):string[] {
  checkDiscoveryScope(scope);
  try {
    const roots=settlementRoots(site,scope), covered=(p:string)=>roots.some(root=>inside(root,p));
    const required=[join(site.root,'spider.db'),join(site.root,'roam','journal.db')];
    const optional=[join(site.root,'usage.db'),join(site.root,'roam','intercom','queue.db'),
      ...readdirSync(site.root).filter(name=>/\.(?:db|sqlite|sqlite3)$/i.test(name)).map(name=>join(site.root,name))];
    const paths=[...new Set([...required,...optional.filter(file=>!!lstatSync(file,{throwIfNoEntry:false}))])].sort(order);
    for (const file of paths) {if (!covered(file)) fail();regular(file);}
    return paths;
  } catch {return fail();}
}

/** Read the settled catalog immutably, then lstat candidates; absent registrations are evidence, not an error. */
export function listSettlementStores(site:Site,scope:DiscoveryScope):SettlementStoreList {
  checkDiscoveryScope(scope);
  try {
    const roots=settlementRoots(site,scope), globals=new Set(globalSettlementStores(site,scope));
    if (!Array.isArray(scope.formerWriters) || scope.formerWriters.length>LIMIT) fail();
    const covered=(p:string)=>roots.some(root=>inside(root,p));
    const pruned=pruneStores(roots,scope.disposablePrefixes),evidence=runEvidenceBoundary(site);
    const candidates=new Set<string>();
    const add=(value:unknown)=>{const file=path(value);if (evidence.contains(file)) fail();if (pruned(file)) return;if (!covered(file)) fail();if (!globals.has(file)) candidates.add(file);};
    for (const writer of scope.formerWriters) {if (!writer || !['worktree','repo'].includes(writer.scope)) fail();add(writer.path);}
    const catalog=join(site.root,'spider.db');
    withSnapshot(catalog,false,db=>{
      const projects=rows(db,'projects','project_key,real_path,git_common_dir,repo_key,db_path',true);
      const links=rows(db,'roam_store_links','store_key,file,storage');
      const folders=rows(db,'roam_folder_associations','path,worktree_key,repo_key');
      const workspaces=rows(db,'roam_workspace_maps','repo_key,workspace_id,path');
      const repos=rows(db,'roam_repo_maps','repo_key,path');
      const byKey=new Map<string,Row>();
      for (const link of links) {if (typeof link.store_key!=='string' || byKey.has(link.store_key)) fail();storeScope(link.store_key);byKey.set(link.store_key,link);add(link.file);}
      for (const row of projects) {
        const project=path(row.project_key), real=path(row.real_path), dbPath=path(row.db_path);
        if (pruned(project) || pruned(real) || pruned(dbPath)) continue;
        if (!inside(project,real) || !covered(project)) fail();add(dbPath);
        const matches=folders.filter(folder=>folder.path===project && folder.repo_key===`repo:${row.repo_key}`);
        const work=matches.length===1 ? byKey.get(String(matches[0].worktree_key)):undefined;
        const repo=matches.length===1 ? byKey.get(String(matches[0].repo_key)):undefined;
        if (work && repo && work.file===dbPath && work.storage==='private' && repo.storage==='private') continue;
        if (dbPath===join(project,'.spider','project.db')) {
          if (row.git_common_dir!=null) add(join(path(row.git_common_dir),'spider','repo.db'));
          else if (real===project) add(join(project,'.spider','repo.db')); else fail();
        }
      }
      for (const folder of folders) {
        if (pruned(path(folder.path))) continue;
        const work=byKey.get(String(folder.worktree_key)),repo=byKey.get(String(folder.repo_key));
        if (!work || !repo || storeScope(folder.worktree_key)!=='worktree' || storeScope(folder.repo_key)!=='repo' || work.storage!==repo.storage) fail();
        add(work.file);add(repo.file);
      }
      for (const row of workspaces) {
        if (typeof row.repo_key!=='string' || typeof row.workspace_id!=='string') fail();
        if (!byKey.has(`worktree:${row.repo_key}:${row.workspace_id}`)) add(join(path(row.path),'.spider','project.db'));
      }
      for (const row of repos) {
        if (pruned(path(row.path))) continue;
        if (typeof row.repo_key!=='string') fail();
        if (byKey.has(`repo:${row.repo_key}`)) continue;
        const project=path(row.path),registration=projects.find(p=>(p.project_key===project || p.real_path===project) && p.git_common_dir!=null);
        if (!registration) fail();add(join(path(registration.git_common_dir),'spider','repo.db'));
      }
      for (const route of rows(db,'run_routes','db_path')) add(route.db_path);
      for (const cursor of rows(db,'roam_cursors','peer_machine,peer_stream')) {
        if (cursor.peer_machine!=='' || typeof cursor.peer_stream!=='string') continue;
        const stream=cursor.peer_stream;
        if (stream.startsWith('spider-local:mapping-intent:')) fail();
        if (stream.startsWith('spider-local:mapping-redirect:')) {
          const data:unknown=JSON.parse(stream.slice('spider-local:mapping-redirect:'.length));
          if (!Array.isArray(data) || data.length!==2) fail();storeScope(data[0]);add(data[1]);
        }
      }
    });
    const runtime=scanPrivateState(site,candidates);
    const walked=scan(roots,file=>file===runtime.root || evidence.contains(file) || pruned(file),{remaining:LIMIT-runtime.selected.size});
    for(const file of runtime.selected)walked.add(file);
    for (const file of walked) {
      if (/\.(?:db|sqlite|sqlite3)$/i.test(file)) add(file);
      const sidecar=/^(.*?)(?:-wal|-shm|-journal|-mj.*)$/.exec(file);
      if (sidecar && walked.has(sidecar[1])) add(sidecar[1]);
    }
    const stores:string[]=[],absent:string[]=[];
    for (const file of [...candidates].sort(order)) {
      const st=lstatSync(file,{throwIfNoEntry:false});
      if (!st) {absent.push(file);continue;}
      if (!userDataFile(st) || realpathSync(file)!==file) fail();
      stores.push(file);
    }
    runtime.recheck();
    evidence.recheck();
    checkDiscoveryScope(scope);
    return {version:1,machine:site.machine,root:site.root,stores,absent};
  } catch(error) {if(error instanceof UnexplainedPrivateStore)throw error;return fail();}
}

export async function discoverEnrolledSources(site:Site, scope:DiscoveryScope, proof?:RetirementInventoryProof, preSettlement?:FormerWriters):Promise<Inventory> {
  checkDiscoveryScope(scope);
  if (!scope) return fail();
  const target = structuredClone(site), approved = structuredClone(scope), retired=proof && retiredInventoryFromProof(target,proof);
  const unchanged = () => canonicalJson(site) === canonicalJson(target) && canonicalJson(scope) === canonicalJson(approved) &&
    (!proof || canonicalJson(retired ?? null)===canonicalJson(retiredInventoryFromProof(target,proof) ?? null));
  const former = await formerWriters(target,approved.roots,retired?.entries.map(entry=>entry.path));
  if (!unchanged() || former.machine !== target.machine) return fail();
  const inventory = await discoverSources(target,{...approved,state:[...new Set([...approved.state,...former.state])]},proof);
  if (!unchanged()) return fail();
  requireWriterCoverage(target,inventory,former);
  if (preSettlement) requireWriterCoverage(target,inventory,preSettlement);
  return inventory;
}

export async function discoverSources(site:Site, scope?:DiscoveryScope, proof?:RetirementInventoryProof):Promise<Inventory> {
  try {
    if (!scope || !Array.isArray(scope.roots) || !scope.roots.length || !Array.isArray(scope.formerWriters) ||
        !Array.isArray(scope.transcriptRoots) || !Array.isArray(scope.state) ||
        [scope.roots,scope.formerWriters,scope.transcriptRoots,scope.state].some(v => v.length > LIMIT)) fail();
    checkDiscoveryScope(scope);
    const roots = [...new Set(scope.roots.map(path))].sort(order);
    for (const root of roots) directory(root);
    const top = roots.filter(root => !roots.some(other => other !== root && inside(other,root)));
    const covered = (p:string) => top.some(root => inside(root,p));
    const retired=proof && retiredInventoryFromProof(site,proof), retiredPaths=new Set(retired?.entries.map(entry=>entry.path) ?? []);
    const pruned=pruneStores(top,scope.disposablePrefixes),evidence=runEvidenceBoundary(site);
    if (proof) {
      const pinned=proof.authority.scope(proof.state.spec);
      if (hash(canonicalJson(pinned))!==proof.state.spec.cut.scope ||
          canonicalJson(pinned.retire?.[site.machine]?.disposablePrefixes ?? [])!==canonicalJson(scope.disposablePrefixes ?? [])) fail();
    }
    const checkRetired=()=>verifyRetiredInventoryFiles(retired,covered);
    checkRetired();
    const temporary = path(tmpdir());
    const scratchSafe = realpathSync(temporary) === temporary && !top.some(root => inside(root,temporary));
    if (!covered(path(site.root)) || !covered(path(site.agentDir))) fail();
    directory(site.root); directory(site.agentDir);
    const identity = readLocalIdentity(site.root);
    if (identity.machineId !== site.machine || identity.role !== site.role) fail();
    for (const root of identity.discoveryRoots) {if (!covered(path(root))) fail(); directory(root);}
    const global = join(site.root,"spider.db"), files = new Map<string,Entry>();
    const add = (file:unknown, scope:Scope, project?:unknown) => {
      const p = path(file), owner = project === undefined || project === null ? undefined : path(project);
      if (!covered(p) || pruned(p) || evidence.contains(p) || owner && (!covered(owner) || pruned(owner) || evidence.contains(owner)) || p === global) fail();
      let entry = files.get(p);
      if (!entry) {entry = {scope,owners:new Set()}; files.set(p,entry);}
      if (entry.scope !== scope || scope === "worktree" && owner && entry.owners.size && !entry.owners.has(owner)) fail();
      if (owner) entry.owners.add(owner);
    };
    const transcriptRoots = new Set<string>([join(site.agentDir,"sessions"),...scope.transcriptRoots.map(path)]);
    const addLocation = (file:string) => {
      const dir = dirname(file);
      if (![...transcriptRoots].some(root => inside(root,dir))) transcriptRoots.add(dir);
    };
    const state = new Set<string>(scope.state.map(path));
    for (const fixed of [join(site.root,"roam","machine.json"),join(site.root,"roam","config.json"),join(site.root,"roam","journal.db")]) state.add(fixed);
    const roam = join(site.root,"roam");
    for (const name of ["intercom-v0.json","peer-policy.json","releases.json"]) {
      const file = join(roam,name);
      if (lstatSync(file,{throwIfNoEntry:false})) state.add(file);
    }
    for (const former of scope.formerWriters) {
      if (!former || former.scope !== "worktree" && former.scope !== "repo") fail();
      if (!retiredPaths.has(former.path)) add(former.path,former.scope,former.project);
    }
    let catalogDigest = "", journalDigest = "";
    const eventDigests = new Map<string,string>();
    withSnapshot(global,scratchSafe, db => {
      catalogDigest = hash(db.serialize());
      const projects = rows(db,"projects","project_key,real_path,git_common_dir,repo_key,db_path",true);
      const links = rows(db,"roam_store_links","store_key,file,storage");
      const folders = rows(db,"roam_folder_associations","path,worktree_key,repo_key");
      const workspaces = rows(db,"roam_workspace_maps","repo_key,workspace_id,path");
      const repos = rows(db,"roam_repo_maps","repo_key,path");
      const hidden=(value:unknown)=>{const file=path(value);return pruned(file) || evidence.contains(file);};
      for (const r of rows(db,"session_bindings","worktree_root")) if (hidden(r.worktree_root)) fail();
      for (const r of rows(db,"run_routes","db_path")) if (hidden(r.db_path)) fail();
      for (const r of [...folders,...workspaces,...repos]) if (hidden(r.path)) fail();
      for (const r of projects) if (hidden(r.real_path)) fail();
      const cursors = rows(db,"roam_cursors","peer_machine,peer_stream");
      const locations = rows(db,"roam_locations","session_id,file");
      const byKey = new Map<string,Row>();
      for (const link of links) {
        if (typeof link.store_key !== "string" || byKey.has(link.store_key)) fail();
        byKey.set(link.store_key,link); add(link.file,storeScope(link.store_key));
      }
      for (const row of projects) {
        const project = path(row.project_key), real = path(row.real_path), dbPath = path(row.db_path);
        if (!inside(project,real)) fail();
        add(dbPath,"worktree",project);
        const matches = folders.filter(folder => folder.path === project && folder.repo_key === `repo:${row.repo_key}`);
        const work = matches.length === 1 ? byKey.get(String(matches[0].worktree_key)) : undefined;
        const repo = matches.length === 1 ? byKey.get(String(matches[0].repo_key)) : undefined;
        const privatePair = work && repo && work.file === dbPath && work.storage === "private" && repo.storage === "private";
        if (privatePair) continue;
        if (dbPath === join(project,".spider","project.db")) {
          if (row.git_common_dir != null) add(join(path(row.git_common_dir),"spider","repo.db"),"repo",project);
          else if (real === project) add(join(project,".spider","repo.db"),"repo",project);
          else fail();
        }
      }
      for (const folder of folders) {
        const project = path(folder.path), work = byKey.get(String(folder.worktree_key)), repo = byKey.get(String(folder.repo_key));
        if (!work || !repo || storeScope(folder.worktree_key) !== "worktree" || storeScope(folder.repo_key) !== "repo" || work.storage !== repo.storage) fail();
        add(work.file,"worktree",project); add(repo.file,"repo");
      }
      for (const row of workspaces) {
        if (typeof row.repo_key !== "string" || typeof row.workspace_id !== "string") fail();
        if (!byKey.has(`worktree:${row.repo_key}:${row.workspace_id}`)) {
          const project = path(row.path); add(join(project,".spider","project.db"),"worktree",project);
        }
      }
      for (const row of repos) {
        if (typeof row.repo_key !== "string") fail();
        if (byKey.has(`repo:${row.repo_key}`)) continue;
        const project = path(row.path), registration = projects.find(p => (p.project_key === project || p.real_path === project) && p.git_common_dir != null);
        if (!registration) fail();
        add(join(path(registration.git_common_dir),"spider","repo.db"),"repo",project);
      }
      for (const row of locations) {
        if (row.file != null) addLocation(path(row.file));
      }
      for (const row of cursors) {
        if (row.peer_machine !== "" || typeof row.peer_stream !== "string") continue;
        const stream = row.peer_stream;
        if (stream.startsWith("spider-local:mapping-intent:")) {
          const data:unknown = JSON.parse(stream.slice("spider-local:mapping-intent:".length));
          if (!Array.isArray(data) || data.length !== 2 || !data[1] || typeof data[1] !== "object") fail();
          const item = data[1] as Row; add(item.target_path,storeScope(item.store_key));
          fail();
        }
        if (stream.startsWith("spider-local:mapping-redirect:")) {
          const data:unknown = JSON.parse(stream.slice("spider-local:mapping-redirect:".length));
          if (!Array.isArray(data) || data.length !== 2) fail();
          add(data[1],storeScope(data[0]));
        }
        if (stream.startsWith("spider-local:relocate-managed:")) {
          const data:unknown = JSON.parse(stream.slice("spider-local:relocate-managed:".length));
          if (!Array.isArray(data) || data.length !== 2) fail();
          const placement = parsePlacement(data[1]);
          if (placement.machineId === site.machine && placement.historyMachine === site.machine) addLocation(path(placement.file));
        }
      }
    });
    withSnapshot(join(site.root,"roam","journal.db"),scratchSafe, db => {
      journalDigest = hash(db.serialize());
      const has = (table:string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
      if (has("roam_operations") && db.prepare("SELECT 1 FROM roam_operations WHERE result_json IS NULL OR typeof(result_json) <> 'text' OR json_valid(result_json) = 0 OR json_type(result_json) <> 'object' LIMIT 1").get()) fail();
      if (has("freeze_journal") && db.prepare("SELECT 1 FROM freeze_journal WHERE state IS NULL OR state NOT IN ('complete','aborted') LIMIT 1").get()) fail();
    });
    const runtime=scanPrivateState(site,new Set([...files.keys(),...retiredPaths]));
    const budget={remaining:LIMIT-runtime.selected.size};
    const walked=scan(top,file=>file===runtime.root || evidence.contains(file) || pruned(file),budget);
    for(const file of runtime.selected){
      walked.add(file);
      // Keep each selected sidecar under its actual name, including mixed case.
      if(!files.has(file) && !retiredPaths.has(file))state.add(file);
    }
    const auxiliary = [join(site.root,"usage.db"),join(roam,"intercom","queue.db")];
    for (const file of auxiliary) if (walked.has(file)) {if (files.has(file)) fail(); state.add(file);}
    for (const name of ["locks","v0-locks","move-folder-locks"]) {
      const dir = join(roam,name);
      if (lstatSync(dir,{throwIfNoEntry:false})) {directory(dir); state.add(dir);}
    }
    const privateDir = join(site.root,"roam","stores");
    for (const file of walked) {
      if (dirname(file) === privateDir && file.endsWith(".db") && !retiredPaths.has(file)) {
        const key = withSnapshot(file,scratchSafe,db => {
          const meta = rows(db,"roam_meta","store_key",true);
          if (meta.length !== 1) fail();
          return meta[0].store_key;
        });
        if (typeof key !== "string" || basename(file) !== `${hash(key)}.db`) fail();
        add(file,storeScope(key));
      }
    }
    for (const [file,entry] of files) {
      if (!walked.has(file)) fail();
      regular(file);
      if (entry.scope === "repo") withSnapshot(file,scratchSafe,db => {db.pragma("schema_version");});
      if (entry.scope === "worktree") withSnapshot(file,scratchSafe,db => {
        const events = childEvents(db);
        eventDigests.set(file,hash(canonicalJson(events)));
        for (const event of events) {
          if (event.type !== "child_transcript") continue;
          if (typeof event.payload !== "string" || typeof event.run_id !== "string") fail();
          const locator:unknown = JSON.parse(event.payload);
          if (!locator || typeof locator !== "object" || Array.isArray(locator)) fail();
          const item = locator as Row;
          if (item.version !== 1) fail();
          if (item.history !== undefined && item.directory === undefined) continue;
          const child = path(item.directory);
          if (item.history !== undefined || basename(child) !== event.run_id || basename(dirname(child)) !== "subagent-sessions") fail();
          directory(child); transcriptRoots.add(dirname(dirname(child)));
        }
      });
    }
    runtime.checkTranscripts(transcriptRoots);
    // Explicit references still receive normal coverage. Never recursively
    // select the runtime tree itself (or an ancestor) as a backup input.
    const selectedDirs:string[]=[];
    for(const file of new Set([...state,...transcriptRoots])){
      if(evidence.overlaps(file))fail();
      if(inside(file,runtime.root))fail();
      if(!inside(runtime.root,file))continue;
      if(lstatSync(file).isDirectory())selectedDirs.push(file);
      else walked.add(file);
    }
    for(const file of scan(selectedDirs,pruned,budget))walked.add(file);
    if (!walked.has(global)) fail();
    for (const entry of retired?.entries ?? []) if (entry.kind!=='absent-registration') {
      if (!walked.has(entry.path) || files.has(entry.path)) fail();state.add(entry.path);
    }
    regular(global);
    for (const file of walked) {
      const base = basename(file);
      if (/\.(?:db|sqlite|sqlite3)$/i.test(base) && file !== global && file !== join(roam,"journal.db") &&
          !auxiliary.includes(file) && !files.has(file) && !retiredPaths.has(file)) fail();
      if (["locks","v0-locks","move-folder-locks"].some(name => inside(join(roam,name),file))) state.add(file);
      if (base.endsWith(".jsonl") && ![...transcriptRoots].some(root => inside(root,file))) fail();
      for (let parent = dirname(file); covered(parent); parent = dirname(parent)) {
        if (basename(parent) === "subagent-sessions" && !transcriptRoots.has(dirname(parent))) fail();
        if (top.includes(parent)) break;
      }
      if (/(?:\.lock|\.lease|\.db-(?:wal|shm|journal)|\.db-mj[^/]*)$/.test(file)) {
        if (inside(roam,file) || [...files.keys()].some(store => inside(dirname(store),file))) state.add(file);
        if ([global,...files.keys(),...auxiliary,join(roam,"journal.db")].some(store => file === `${store}-wal` || file === `${store}-shm` || file === `${store}-journal` || file.startsWith(`${store}-mj`))) state.add(file);
      }
    }
    rejectUnknownSqlite([...walked].filter(file => file !== global && file !== join(roam,"journal.db") &&
      !auxiliary.includes(file) && !files.has(file) && !retiredPaths.has(file)));
    for (const r of transcriptRoots) {
      if (!covered(r)) fail();
      directory(r);
      if ([...transcriptRoots].some(other => other !== r && inside(other,r))) fail();
      state.add(r);
      for (const file of walked) if (inside(r,file) && /\.jsonl$/i.test(file)) state.add(file);
    }
    for (const file of state) {
      if (!covered(file)) fail();
      const st = lstatSync(file);
      if (st.isDirectory()) directory(file);
      else {if (!walked.has(file)) fail(); regular(file);}
    }
    const projects:SourceList["projects"] = [], repos:SourceList["repos"] = [], additional:SourceList["additional"] = [];
    for (const [file,entry] of [...files].sort(([a],[b]) => order(a,b))) {
      if (entry.owners.size) for (const owner of [...entry.owners].sort(order)) (entry.scope === "repo" ? repos : projects).push({path:file,project:owner});
      else additional.push({path:file,scope:entry.scope});
    }
    if (withSnapshot(global,scratchSafe,db => hash(db.serialize())) !== catalogDigest ||
        withSnapshot(join(site.root,"roam","journal.db"),scratchSafe,db => hash(db.serialize())) !== journalDigest) fail();
    for (const [file,digest] of eventDigests) {
      if (withSnapshot(file,scratchSafe,db => hash(canonicalJson(childEvents(db)))) !== digest) fail();
    }
    const sources = parseSourceList({version:1,machine:site.machine,globalRoot:site.root,projects,repos,additional,transcriptRoots:[...transcriptRoots]});
    checkRetired();
    const body = {sources,stores:[global,...files.keys()].sort(order),state:[...state].sort(order),replyBytes:identity.limits.replyBytes,...(retired?{retired}:{})};
    if (canonicalJson(readLocalIdentity(site.root)) !== canonicalJson(identity)) fail();
    runtime.recheck();
    evidence.recheck();
    checkDiscoveryScope(scope);
    return {...body,digest:digestInventory(body)};
  } catch(error) {if(error instanceof UnexplainedPrivateStore)throw error;return fail();}
}

export function checkRetiredInventory(input:Inventory,run:string):void {
  if (Object.hasOwn(input,"retired") && !input.retired) fail();
  if (input.retired) {
    const retired=input.retired, keys=Object.keys(retired).sort().join(',');
    if (keys!=='action,auditSha256,counts,entries,run' || retired.run!==run || !/^[a-f0-9]{64}$/.test(retired.action) ||
        !/^[a-f0-9]{64}$/.test(retired.auditSha256) || !Array.isArray(retired.entries) || !validRetireCounts(retired.counts) ||
        retired.counts.orphanBinding!==0) fail();
    const seen=new Set<string>(),counts={absent:0,stub:0,legacy:0};
    for (const entry of retired.entries) {
      if (!entry || !absolute(entry.path) || seen.has(entry.path) || input.stores.includes(entry.path)) fail();seen.add(entry.path);
      if (entry.kind==='absent-registration') {
        if (Object.keys(entry).sort().join(',')!=='kind,path') fail();counts.absent++;
      } else {
        if (!['stub-store','legacy-store'].includes(entry.kind) || Object.keys(entry).sort().join(',')!=='dev,ino,kind,path,sha256' ||
            decimal(entry.dev)!==entry.dev || decimal(entry.ino)!==entry.ino || !/^[a-f0-9]{64}$/.test(entry.sha256) || !input.state.includes(entry.path)) fail();
        counts[entry.kind==='stub-store'?'stub':'legacy']++;
      }
    }
    if (counts.absent!==retired.counts.absent || counts.stub!==retired.counts.stub || counts.legacy!==retired.counts.legacy ||
        canonicalJson([...seen].sort(order))!==canonicalJson(retired.entries.map(entry=>entry.path))) fail();
  }
}
export async function inventoryEvidence(site:Site,input:Inventory,at:Stage["manifest"]["from"]):Promise<Artifact> {
  try {
    assertEvidenceBudget(input,64 * 1024 * 1024);
    if (!input || !['digest,replyBytes,sources,state,stores','digest,replyBytes,retired,sources,state,stores'].includes(Object.keys(input).sort().join(',')) ||
        input.sources.machine !== site.machine || input.sources.globalRoot !== site.root ||
        canonicalJson(input.sources) !== canonicalJson(parseSourceList(input.sources)) ||
        !Array.isArray(input.stores) || !Array.isArray(input.state) ||
        !Number.isSafeInteger(input.replyBytes) || input.replyBytes < 1) fail();
    const expected = [...new Set([join(site.root,"spider.db"),...input.sources.projects.map(p => p.path),...input.sources.repos.map(p => p.path),...input.sources.additional.map(p => p.path)])].sort(order);
    if (canonicalJson(input.stores) !== canonicalJson(expected) || input.state.some(p => !absolute(p)) ||
        canonicalJson([...new Set(input.state)].sort(order)) !== canonicalJson(input.state)) fail();
    checkRetiredInventory(input,at.run);
    const body = {sources:input.sources,stores:input.stores,state:input.state,replyBytes:input.replyBytes,...(input.retired?{retired:input.retired}:{})};
    if (digestInventory(body) !== input.digest) fail();
    const bytes = Buffer.from(canonicalJson(input));
    if (bytes.length > 64 * 1024 * 1024) fail();
    const name = "inventory.json", output = artifactPath(site,at.run,at.action,at.slot,name);
    const same = (a:Stats,b:Stats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode &&
      a.uid === b.uid && a.nlink === 1 && b.nlink === 1 && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
    const safe = (s:Stats) => s.isFile() && s.nlink === 1 && (s.mode & 0o7777) === 0o600 &&
      (!process.getuid || s.uid === process.getuid()) && s.size === bytes.length;
    const fd = openSync(output,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    let written:Stats;
    try {writeFileSync(fd,bytes); fsyncSync(fd); written = fstatSync(fd); if (!safe(written)) fail();} finally {closeSync(fd);}
    const verify = openSync(output,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const before = fstatSync(verify);
      if (!same(written,before) || !readFileSync(verify).equals(bytes) || !same(before,fstatSync(verify))) fail();
    } finally {closeSync(verify);}
    const dir = openSync(dirname(output),constants.O_RDONLY);
    try {fsyncSync(dir);} finally {closeSync(dir);}
    if (artifactPath(site,at.run,at.action,at.slot,name) !== output || !same(written,lstatSync(output))) fail();
    return {name,sha256:hash(bytes),bytes:bytes.length};
  } catch {return fail();}
}
