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
import { artifactPath, canonicalJson, type Artifact, type Site, type Stage } from "./deploy-wire";
import type { Digest } from "./fleet-record";
import { formerWriters, requireWriterCoverage } from "./deploy-ledger-writers";

// The caller binds this to the approved, independently obtained site scope.
export type DiscoveryScope = {
  roots: readonly string[];
  formerWriters: readonly {path:string;scope:"worktree"|"repo";project?:string}[];
  transcriptRoots: readonly string[];
  state: readonly string[];
};
export type Inventory = {sources:SourceList;stores:readonly string[];state:readonly string[];replyBytes:number;digest:Digest};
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
  if (!s.isDirectory() || s.isSymbolicLink() || realpathSync(value) !== value || process.getuid && s.uid !== process.getuid()) fail();
}
function regular(value:string):void {
  const s = lstatSync(value);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 || realpathSync(value) !== value || process.getuid && s.uid !== process.getuid()) fail();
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
function scan(roots:readonly string[]):Set<string> {
  const files = new Set<string>(), stack = [...roots].sort(order).reverse();
  let count = 0;
  while (stack.length) {
    const dir = stack.pop()!;
    directory(dir);
    const before = lstatSync(dir);
    const names = readdirSync(dir).sort(order);
    count += names.length;
    if (count > LIMIT) fail();
    for (const name of names) {
      const file = join(dir,name), st = lstatSync(file);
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
  if (!first.isFile() || first.nlink !== 1n || (process.getuid && first.uid !== BigInt(process.getuid())) || fs.realpathSync(file) !== file) process.exit(2);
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

export async function discoverEnrolledSources(site:Site, scope:DiscoveryScope):Promise<Inventory> {
  if (!scope) return fail();
  const target = structuredClone(site), approved = structuredClone(scope);
  const unchanged = () => canonicalJson(site) === canonicalJson(target) && canonicalJson(scope) === canonicalJson(approved);
  const former = await formerWriters(target,approved.roots);
  if (!unchanged() || former.machine !== target.machine) return fail();
  const inventory = await discoverSources(target,{...approved,state:[...new Set([...approved.state,...former.state])]});
  if (!unchanged()) return fail();
  requireWriterCoverage(target,inventory,former);
  return inventory;
}

export async function discoverSources(site:Site, scope?:DiscoveryScope):Promise<Inventory> {
  try {
    if (!scope || !Array.isArray(scope.roots) || !scope.roots.length || !Array.isArray(scope.formerWriters) ||
        !Array.isArray(scope.transcriptRoots) || !Array.isArray(scope.state) ||
        [scope.roots,scope.formerWriters,scope.transcriptRoots,scope.state].some(v => v.length > LIMIT)) fail();
    const roots = [...new Set(scope.roots.map(path))].sort(order);
    for (const root of roots) directory(root);
    const top = roots.filter(root => !roots.some(other => other !== root && inside(other,root)));
    const covered = (p:string) => top.some(root => inside(root,p));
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
      if (!covered(p) || owner && !covered(owner) || p === global) fail();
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
      add(former.path,former.scope,former.project);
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
    const walked = scan(top);
    const auxiliary = [join(site.root,"usage.db"),join(roam,"intercom","queue.db")];
    for (const file of auxiliary) if (walked.has(file)) {if (files.has(file)) fail(); state.add(file);}
    for (const name of ["locks","v0-locks","move-folder-locks"]) {
      const dir = join(roam,name);
      if (lstatSync(dir,{throwIfNoEntry:false})) {directory(dir); state.add(dir);}
    }
    const privateDir = join(site.root,"roam","stores");
    for (const file of walked) {
      if (dirname(file) === privateDir && file.endsWith(".db")) {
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
    if (!walked.has(global)) fail();
    regular(global);
    for (const file of walked) {
      const base = basename(file);
      if (/\.(?:db|sqlite|sqlite3)$/i.test(base) && file !== global && file !== join(roam,"journal.db") &&
          !auxiliary.includes(file) && !files.has(file)) fail();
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
      !auxiliary.includes(file) && !files.has(file)));
    for (const r of transcriptRoots) {
      if (!covered(r)) fail();
      directory(r);
      if ([...transcriptRoots].some(other => other !== r && inside(other,r))) fail();
      state.add(r);
      for (const file of walked) if (inside(r,file) && file.endsWith(".jsonl")) state.add(file);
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
    const body = {sources,stores:[global,...files.keys()].sort(order),state:[...state].sort(order),replyBytes:identity.limits.replyBytes};
    if (canonicalJson(readLocalIdentity(site.root)) !== canonicalJson(identity)) fail();
    return {...body,digest:digestInventory(body)};
  } catch {return fail();}
}

export async function inventoryEvidence(site:Site,input:Inventory,at:Stage["manifest"]["from"]):Promise<Artifact> {
  try {
    assertEvidenceBudget(input,64 * 1024 * 1024);
    if (!input || Object.keys(input).sort().join(",") !== "digest,replyBytes,sources,state,stores" ||
        input.sources.machine !== site.machine || input.sources.globalRoot !== site.root ||
        canonicalJson(input.sources) !== canonicalJson(parseSourceList(input.sources)) ||
        !Array.isArray(input.stores) || !Array.isArray(input.state) ||
        !Number.isSafeInteger(input.replyBytes) || input.replyBytes < 1) fail();
    const expected = [...new Set([join(site.root,"spider.db"),...input.sources.projects.map(p => p.path),...input.sources.repos.map(p => p.path),...input.sources.additional.map(p => p.path)])].sort(order);
    if (canonicalJson(input.stores) !== canonicalJson(expected) || input.state.some(p => !absolute(p)) ||
        canonicalJson([...new Set(input.state)].sort(order)) !== canonicalJson(input.state)) fail();
    const body = {sources:input.sources,stores:input.stores,state:input.state,replyBytes:input.replyBytes};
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
