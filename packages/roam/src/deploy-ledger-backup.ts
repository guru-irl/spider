import type {MigrationState,Pin} from './fleet-migration';
import {privateBytes,publishEvidence} from './fleet-observe';
import type { At, Cold } from './deploy-migration';
export type { Cold } from './deploy-migration';
import type { Inventory } from './deploy-ledger-sources';
export type { Inventory } from './deploy-ledger-sources';
import { createHash } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statfsSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { openSqliteRaw } from "@spider/db-core";
import type { Digest } from "./fleet-record";
import { requireMigrationQuiet } from "./deploy-roster";
import { requireMigrationRestarters, type InhibitionJournal } from "./deploy-inhibit";
import { parseSourceList } from "./ledger-upgrade-inventory";
import { assertNotPlantable } from "./preflight-launch";
import { artifactPath, canonicalJson, strictFleetJson, type Artifact, type Site } from "./deploy-wire";

// The local digest is sealed before manifest publication. The hub independently
// publishes the complete set and reads every candidate back on its source.
export type BackupPorts = { cold: Cold; pin(site: Site, generation: "A" | "B", digest: Digest): Promise<Digest> };

type Stamp = ReturnType<typeof stamp>;
type SourceFile = { source: string; stat: Stamp };
type SourceDir = { source: string; stat: Stamp };
type FileRow = { source: string; name: string; bytes: number; sha256: Digest; mode: number };
type DirRow = { source: string; mode: number };
type SetManifest = { version: 1; machine: string; generation: "A" | "B"; from: At; inventory: Digest;
  stores: string[]; roots: string[]; dirs: DirRow[]; files: FileRow[]; versions: { source: string; version: number | null }[] };
const MAX_ENTRIES = 20000, MANIFEST_LIMIT = 1024 * 1024, MARGIN = 16n * 1024n * 1024n;
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const hex = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function check(ok: unknown): asserts ok { if (!ok) throw Error("backup-held"); }
function absolute(path: unknown): path is string {
  return typeof path === "string" && path.length > 1 && path.length <= 4096 && isAbsolute(path) && resolve(path) === path && !/[\x00-\x1f\x7f]/.test(path);
}
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}
function stamp(path: string) { return lstatSync(path, { bigint: true }); }
function same(a: Stamp, b: Stamp): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.nlink === b.nlink && a.mode === b.mode &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function secureDir(path: string, output = false): Stamp {
  check(absolute(path) && realpathSync(path) === path);
  const st = stamp(path);
  check(typeof process.getuid === "function" && st.isDirectory() && st.uid === BigInt(process.getuid()) &&
    (output ? (st.mode & 0o7777n) === 0o700n : (st.mode & 0o022n) === 0n));
  assertNotPlantable([{ path, kind: "source-dir" }]);
  return st;
}
function secureFile(path: string, output = false): Stamp {
  check(absolute(path) && realpathSync(path) === path);
  const st = stamp(path);
  check(typeof process.getuid === "function" && st.isFile() && st.uid === BigInt(process.getuid()) && st.nlink === 1n &&
    (output ? (st.mode & 0o7777n) === 0o600n : (st.mode & 0o022n) === 0n) && st.size <= BigInt(Number.MAX_SAFE_INTEGER));
  assertNotPlantable([{ path, kind: "source-file" }]);
  return st;
}
function syncDir(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function fileHash(path: string, expected: Stamp, output = false): { sha256: string; bytes: number } {
  check(same(expected, secureFile(path, output)));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    check(same(expected, fstatSync(fd, { bigint: true })));
    const h = createHash("sha256"), buf = Buffer.allocUnsafe(65536); let n: number, bytes = 0;
    while ((n = readSync(fd, buf, 0, buf.length, null)) !== 0) { h.update(buf.subarray(0, n)); bytes += n; }
    check(BigInt(bytes) === expected.size && same(expected, fstatSync(fd, { bigint: true })) && same(expected, secureFile(path, output)));
    return { sha256: h.digest("hex"), bytes };
  } finally { closeSync(fd); }
}
function copyStable(source: SourceFile, destination: string): { sha256: string; bytes: number } {
  const src = openSync(source.source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let out: number | undefined;
  try {
    check(same(source.stat, secureFile(source.source)) && same(source.stat, fstatSync(src, { bigint: true })));
    out = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    fchmodSync(out, 0o600);
    const h = createHash("sha256"), buf = Buffer.allocUnsafe(65536); let n: number, bytes = 0;
    while ((n = readSync(src, buf, 0, buf.length, null)) !== 0) {
      h.update(buf.subarray(0, n)); bytes += n;
      for (let written = 0; written < n;) {
        const count = writeSync(out, buf, written, n - written); check(count > 0); written += count;
      }
    }
    check(BigInt(bytes) === source.stat.size && same(source.stat, fstatSync(src, { bigint: true })) && same(source.stat, secureFile(source.source)));
    fsyncSync(out);
    const sha256 = h.digest("hex");
    check(fileHash(source.source, source.stat).sha256 === sha256);
    const copy = secureFile(destination, true), result = fileHash(destination, copy, true);
    check(result.sha256 === sha256 && result.bytes === bytes);
    return { sha256, bytes };
  } finally { if (out !== undefined) closeSync(out); closeSync(src); }
}
async function quiet(site: Site, at: At, p: BackupPorts): Promise<void> {
  const proof = await p.cold(site, at);
  requireMigrationQuiet(proof.census); requireMigrationRestarters(proof.restarters);
}
function sidecars(source: string): string[] {
  const dir = dirname(source), base = basename(source), before = secureDir(dir);
  const found = readdirSync(dir).filter(name => name === `${base}-wal` || name === `${base}-shm` ||
    name === `${base}-journal` || name.startsWith(`${base}-mj`)).sort(order).map(name => join(dir, name));
  check(same(before, secureDir(dir)));
  return found;
}
function sources(inventory: Inventory, slot: string, machine: string): { files: SourceFile[]; dirs: SourceDir[] } {
  check(inventory && hex(inventory.digest) && Number.isSafeInteger(inventory.replyBytes) && inventory.replyBytes > 0 &&
    Array.isArray(inventory.stores) && inventory.stores.length > 0 && Array.isArray(inventory.state));
  const list = parseSourceList(inventory.sources);
  check(list.machine === machine && inventory.stores.every(absolute) && inventory.state.every(absolute));
  check(new Set(inventory.stores).size === inventory.stores.length && new Set(inventory.state).size === inventory.state.length);
  check(list.transcriptRoots.every(root => inventory.state.some(state => inside(state, root))));
  const files = new Map<string, SourceFile>(), dirs = new Map<string, SourceDir>(), identities = new Set<string>();
  function addFile(path: string) {
    check(!files.has(path) && !inside(slot, path) && !inside(path, slot) && files.size + dirs.size < MAX_ENTRIES);
    const stat = secureFile(path), id = `${stat.dev}:${stat.ino}`;
    check(!identities.has(id)); identities.add(id); files.set(path, { source: path, stat });
  }
  function walk(path: string, depth: number) {
    check(depth < 128 && !inside(slot, path) && !inside(path, slot));
    const file = files.get(path), directory = dirs.get(path);
    if (file) { check(same(file.stat, secureFile(path))); return; }
    if (directory) { check(same(directory.stat, secureDir(path))); return; }
    check(files.size + dirs.size < MAX_ENTRIES);
    const stat = stamp(path);
    if (!stat.isDirectory()) { addFile(path); return; }
    const before = secureDir(path); dirs.set(path, { source: path, stat: before });
    for (const name of readdirSync(path).sort(order)) walk(join(path, name), depth + 1);
    check(same(before, secureDir(path)));
  }
  for (const store of [...inventory.stores].sort(order)) { addFile(store); for (const sidecar of sidecars(store)) addFile(sidecar); }
  for (const path of [...inventory.state].sort(order)) walk(path, 0);
  return { files: [...files.values()].sort((a, b) => order(a.source, b.source)), dirs: [...dirs.values()].sort((a, b) => order(a.source, b.source)) };
}
function sameSources(a: ReturnType<typeof sources>, b: ReturnType<typeof sources>): void {
  check(a.files.length === b.files.length && a.dirs.length === b.dirs.length);
  for (let i = 0; i < a.files.length; i++) check(a.files[i].source === b.files[i].source && same(a.files[i].stat, b.files[i].stat));
  for (let i = 0; i < a.dirs.length; i++) check(a.dirs[i].source === b.dirs[i].source && same(a.dirs[i].stat, b.dirs[i].stat));
}
function readRows(site: Site, at: At, rows: readonly FileRow[]): void {
  for (const row of rows) {
    const path = artifactPath(site, at.run, at.action, at.slot, row.name), stat = secureFile(path, true);
    check(stat.size === BigInt(row.bytes));
    const value = fileHash(path, stat, true);
    check(value.bytes === row.bytes && value.sha256 === row.sha256);
  }
}
function validateDb(site: Site, at: At, store: string, rows: readonly FileRow[]): number | null {
  const find = (path: string) => rows.find(row => row.source === path);
  const main = find(store); check(main);
  // Super-journals contain external names and cannot safely be replayed here.
  if (rows.some(row => row.source.startsWith(`${store}-mj`))) return null;
  const slot = dirname(artifactPath(site, at.run, at.action, at.slot, main.name));
  const work = mkdtempSync(join(slot, ".validate-")), owner = secureDir(work, true), parent = secureDir(slot, true);
  try {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const row = find(store + suffix);
      if (row) {
        const source = artifactPath(site, at.run, at.action, at.slot, row.name), stat = secureFile(source, true);
        const copied = copyStable({ source, stat }, join(work, `copy.db${suffix}`));
        check(copied.bytes === row.bytes && copied.sha256 === row.sha256);
      }
    }
    const mainPath = join(work, "copy.db"), header = Buffer.alloc(100), fd = openSync(mainPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      check(readSync(fd, header, 0, 100, 0) === 100 && header.subarray(0, 16).toString("binary") === "SQLite format 3\0");
      check((header[18] === 1 && header[19] === 1) || (header[18] === 2 && header[19] === 2));
      check(!find(store + "-wal") || header[18] === 2 && header[19] === 2);
    } finally { closeSync(fd); }
    const db = openSqliteRaw(mainPath, { fileMustExist: true });
    try {
      const version = db.pragma("user_version", { simple: true });
      check(typeof version === "number" && Number.isSafeInteger(version) && version >= 0 &&
        db.pragma("quick_check", { simple: true }) === "ok" && (db.pragma("foreign_key_check") as unknown[]).length === 0);
      return version;
    } finally { db.close(); }
  } finally {
    const current = secureDir(work, true), parentNow = secureDir(slot, true);
    check(current.dev === owner.dev && current.ino === owner.ino && parentNow.dev === parent.dev && parentNow.ino === parent.ino);
    rmSync(work, { recursive: true, force: true });
  }
}
function exact(value: unknown, fields: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}
function parseManifest(bytes: Buffer, site: Site, from: At): SetManifest {
  check(bytes.length <= MANIFEST_LIMIT);
  const v = strictFleetJson(bytes);
  check(exact(v, ["version", "machine", "generation", "from", "inventory", "stores", "roots", "dirs", "files", "versions"]) &&
    v.version === 1 && v.machine === site.machine && (v.generation === "A" || v.generation === "B") && hex(v.inventory) &&
    canonicalJson(v.from) === canonicalJson(from) && Array.isArray(v.stores) && v.stores.length > 0 && v.stores.every(absolute) &&
    Array.isArray(v.roots) && v.roots.every(absolute) && Array.isArray(v.dirs) && Array.isArray(v.files) && v.files.length > 0 &&
    v.dirs.length + v.files.length <= MAX_ENTRIES && Array.isArray(v.versions) && v.versions.length === v.stores.length &&
    Buffer.from(canonicalJson(v)).equals(bytes));
  const m = v as unknown as SetManifest;
  check(new Set(m.stores).size === m.stores.length && new Set(m.roots).size === m.roots.length);
  let previous = "";
  for (const [i, row] of m.files.entries()) {
    check(exact(row, ["source", "name", "bytes", "sha256", "mode"]) && absolute(row.source) && row.source > previous &&
      row.name === `entry-${i}` && Number.isSafeInteger(row.bytes) && row.bytes >= 0 && hex(row.sha256) &&
      Number.isInteger(row.mode) && row.mode >= 0 && row.mode <= 0o7777);
    previous = row.source;
  }
  previous = "";
  for (const dir of m.dirs) {
    check(exact(dir, ["source", "mode"]) && absolute(dir.source) && dir.source > previous && Number.isInteger(dir.mode) && dir.mode >= 0 && dir.mode <= 0o7777);
    previous = dir.source;
  }
  check(m.versions.every((row, i) => exact(row, ["source", "version"]) && row.source === m.stores[i] &&
    (row.version === null || Number.isSafeInteger(row.version) && row.version >= 0)) &&
    m.stores.every(store => m.files.some(row => row.source === store)));
  return m;
}
function readManifest(site: Site, ref: InhibitionJournal): SetManifest {
  check(ref.artifact.name === "backup.json" && hex(ref.artifact.sha256) && Number.isSafeInteger(ref.artifact.bytes) && ref.artifact.bytes <= MANIFEST_LIMIT);
  const path = artifactPath(site, ref.from.run, ref.from.action, ref.from.slot, ref.artifact.name), before = secureFile(path, true);
  check(before.size === BigInt(ref.artifact.bytes));
  const result = fileHash(path, before, true);
  check(result.sha256 === ref.artifact.sha256 && result.bytes === ref.artifact.bytes);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    check(same(before, fstatSync(fd, { bigint: true })));
    const bytes = readFileSync(fd);
    check(same(before, fstatSync(fd, { bigint: true })) && same(before, secureFile(path, true)) && hash(bytes) === ref.artifact.sha256);
    return parseManifest(bytes, site, ref.from);
  } finally { closeSync(fd); }
}

/** Resolve fixed helper inputs only from a journal-selected A manifest and its checked copies. */
export function verifiedSyncCopies(site:Site,ref:InhibitionJournal):import('./deploy-sync-process').CohortEvidence & {stores():string[]} {
  const {from}=ref,manifest=readManifest(site,ref);
  check(from.slot==='act' && manifest.generation==='A');
  const files=new Map(manifest.files.map(row=>[row.source,row])),sidecars=new Set<string>();
  for(const {source} of manifest.files){
    for(let i=source.indexOf('-mj');i!==-1;i=source.indexOf('-mj',i+3))sidecars.add(source.slice(0,i));
    const match=/^(.*)(?:-wal|-shm|-journal)$/.exec(source);
    if(match)sidecars.add(match[1]);
  }
  function entry(source:string){
    const row=files.get(source);
    check(row && !sidecars.has(source));
    readRows(site,from,[row]);
    return {path:artifactPath(site,from.run,from.action,from.slot,row.name),sha256:row.sha256};
  }
  return {root:site.root,stores:()=>manifest.stores.map(file=>entry(file).path),catalog:entry(join(site.root,'spider.db')).path,
    journal:entry(join(site.root,'roam/journal.db')).path,configSha256:entry(join(site.root,'roam/config.json')).sha256};
}

/** A and B must describe the same files. Only a store or operation journal
 * can change, and only after a separate table-level comparison succeeds. */
export function verifiedSyncChanges(site:Site,before:InhibitionJournal,after:InhibitionJournal):{before:string;after:string}[]{
  const a=readManifest(site,before),b=readManifest(site,after);
  const sameLayout=(m:SetManifest)=>canonicalJson({inventory:m.inventory,stores:m.stores,roots:m.roots,dirs:m.dirs,versions:m.versions,
    files:m.files.map(({source,mode})=>({source,mode}))});
  check(a.generation==='A' && b.generation==='B' && a.from.run===b.from.run && a.from.action!==b.from.action &&
    a.from.slot==='act' && b.from.slot==='act' && sameLayout(a)===sameLayout(b));
  readRows(site,a.from,a.files);readRows(site,b.from,b.files);
  const stores=new Set([...a.stores,join(site.root,'roam/journal.db')]);
  return a.files.flatMap((left,i)=>{
    const right=b.files[i];
    if(left.bytes===right.bytes && left.sha256===right.sha256)return [];
    check(stores.has(left.source));
    return [{before:artifactPath(site,a.from.run,a.from.action,a.from.slot,left.name),
      after:artifactPath(site,b.from.run,b.from.action,b.from.slot,right.name)}];
  });
}

export async function backup(site: Site, inventory: Inventory, generation: "A" | "B", p: BackupPorts, at: At): Promise<Artifact> {
  try { return await capture(site, inventory, generation, p, at); }
  catch { throw Error("backup-held"); }
}
async function capture(site: Site, inventory: Inventory, generation: "A" | "B", p: BackupPorts, at: At): Promise<Artifact> {
  check(generation === "A" || generation === "B");
  const manifestPath = artifactPath(site, at.run, at.action, at.slot, "backup.json"), slot = dirname(manifestPath);
  const slotStat = secureDir(slot, true);
  await quiet(site, at, p);
  const input = structuredClone(inventory), initial = sources(input, slot, site.machine);
  const space = statfsSync(slot, { bigint: true });
  const bytes = initial.files.reduce((sum, file) => sum + file.stat.size, 0n);
  check(initial.files.every(file => file.stat.dev === slotStat.dev) && initial.dirs.every(dir => dir.stat.dev === slotStat.dev) &&
    space.bavail * space.bsize >= bytes * 4n + MARGIN);
  const files: FileRow[] = [];
  for (const [i, source] of initial.files.entries()) {
    const current = secureDir(slot, true);
    check(slotStat.dev === current.dev && slotStat.ino === current.ino);
    const name = `entry-${i}`, destination = artifactPath(site, at.run, at.action, at.slot, name);
    const result = copyStable(source, destination);
    files.push({ source: source.source, name, ...result, mode: Number(source.stat.mode & 0o7777n) });
  }
  syncDir(slot);
  sameSources(initial, sources(input, slot, site.machine));
  const stores = [...input.stores].sort(order), roots = [...input.state].sort(order);
  const versions = stores.map(source => ({ source, version: validateDb(site, at, source, files) }));
  readRows(site, at, files);
  const manifest: SetManifest = { version: 1, machine: site.machine, generation, from: at, inventory: input.digest, stores, roots,
    dirs: initial.dirs.map(d => ({ source: d.source, mode: Number(d.stat.mode & 0o7777n) })), files, versions };
  const body = Buffer.from(canonicalJson(manifest)); check(body.length <= MANIFEST_LIMIT);
  const digest = hash(body);
  await quiet(site, at, p);
  sameSources(initial, sources(input, slot, site.machine));
  for (const [i, source] of initial.files.entries()) check(fileHash(source.source, source.stat).sha256 === files[i].sha256);
  check(await p.pin(site, generation, digest) === digest);
  await quiet(site, at, p);
  sameSources(initial, sources(input, slot, site.machine));
  for (const [i, source] of initial.files.entries()) check(fileHash(source.source, source.stat).sha256 === files[i].sha256);
  readRows(site, at, files);
  check(secureDir(slot, true).dev === slotStat.dev && secureDir(slot, true).ino === slotStat.ino);
  const fd = openSync(manifestPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { fchmodSync(fd, 0o600); writeFileSync(fd, body); fsyncSync(fd); } finally { closeSync(fd); }
  syncDir(slot);
  const artifact = { name: "backup.json", sha256: digest, bytes: body.length };
  readManifest(site, { artifact, from: at });
  return artifact;
}

export function backupSources(site:Site,pin:InhibitionJournal):string[]{
  const {stores,roots}=readManifest(site,pin);
  return [...new Set([...stores,...roots])];
}

export async function verifyBackupSet(site: Site, pin: InhibitionJournal, untouched: readonly string[], p: BackupPorts, at: At): Promise<void> {
  try { await verify(site, pin, untouched, p, at); }
  catch { throw Error("backup-held"); }
}
async function verify(site: Site, pin: InhibitionJournal, untouched: readonly string[], p: BackupPorts, at: At): Promise<void> {
  check(pin.from.run === at.run);
  artifactPath(site, at.run, at.action, at.slot, "backup.json");
  await quiet(site, at, p);
  const m = readManifest(site, pin);
  check(await p.pin(site, m.generation, pin.artifact.sha256) === pin.artifact.sha256);
  check(Array.isArray(untouched) && new Set(untouched).size === untouched.length && untouched.every(path => absolute(path) &&
    (m.files.some(row => row.source === path) || m.dirs.some(row => row.source === path))));
  readRows(site, pin.from, m.files);
  for (const [i, store] of m.stores.entries()) {
    check(sidecars(store).length === 0 && !m.files.some(row => row.source === `${store}-wal` || row.source === `${store}-shm` ||
      row.source === `${store}-journal` || row.source.startsWith(`${store}-mj`)));
    check(m.versions[i].version !== null && validateDb(site, pin.from, store, m.files) === m.versions[i].version);
  }
  const checkUntouched = () => {
    for (const row of m.files) if (untouched.some(path => inside(path, row.source))) {
      const stat = secureFile(row.source), value = fileHash(row.source, stat);
      check(value.bytes === row.bytes && value.sha256 === row.sha256 && Number(stat.mode & 0o7777n) === row.mode);
    }
    for (const dir of m.dirs) if (untouched.some(path => inside(path, dir.source))) {
      const before = secureDir(dir.source);
      check(Number(before.mode & 0o7777n) === dir.mode);
      const expected = [...m.dirs, ...m.files].filter(row => dirname(row.source) === dir.source).map(row => basename(row.source)).sort(order);
      const actual = readdirSync(dir.source).sort(order);
      check(canonicalJson(actual) === canonicalJson(expected) && same(before, secureDir(dir.source)));
    }
    for (const store of m.stores) check(sidecars(store).length === 0);
  };
  checkUntouched();
  readRows(site, pin.from, m.files);
  await quiet(site, at, p);
  check(await p.pin(site, m.generation, pin.artifact.sha256) === pin.artifact.sha256);
  await quiet(site, at, p);
  checkUntouched();
  readRows(site, pin.from, m.files);
}


export function candidatePorts(site:Site,from:At,generation:'A'|'B',cold:Cold,phase:'capture'|'readback'):BackupPorts {
  check(from.slot==='act');
  const path=artifactPath(site,from.run,from.action,from.slot,'backup-pin.json');
  return {cold,async pin(target,which,sha256){
    check(canonicalJson(target)===canonicalJson(site) && which===generation && hex(sha256));
    const bytes=Buffer.from(canonicalJson({machine:site.machine,from,generation,sha256}));
    if(phase==='capture')publishEvidence(path,bytes);
    const saved=privateBytes(path,4096);
    check(saved.equals(bytes));
    return (strictFleetJson(saved) as {sha256:string}).sha256;
  }};
}

/** Local refs are transfer destinations. Only the original action and machine
 * can identify a backup set; never derive them from a copied manifest. */
export function backupIndex(site:Site,state:MigrationState,parent:string,generation:'A'|'B',input:unknown):{
  version:1;run:string;generation:'A'|'B';parent:string;backups:Pin[];
}{
  const {run,hub,machines}=state.spec,verb=generation==='A'?'db:backup-a':'db:backup-b';
  check(site.machine===hub && site.role==='hub' && machines.length===8 && new Set(machines).size===8 &&
    exact(input,['version','generation','backups']) && input.version===1 && input.generation===generation && Array.isArray(input.backups));
  const local=input.backups as Pin[];
  check(local.length===machines.length);
  const backups=machines.map(machine=>{
    const children=state.children.filter(c=>c.verb===verb && c.target===machine && c.parent===parent);
    const child=children[0],result=child?.result;
    check(children.length===1 && result?.outcome==='success' && result.pin.machine===machine);
    const original=result.pin,{from,artifact}=original.ref;
    check(from.run===run && from.action===child.action && from.slot==='act' && artifact.name==='backup.json' && artifact.bytes<=MANIFEST_LIMIT);
    let ref=original.ref;
    if(machine!==hub){
      const transfers=state.transfers.filter(t=>t.kind==='transfer' && t.parent===parent && t.pin.machine===hub && canonicalJson(t.source)===canonicalJson(original));
      check(transfers.length===1);ref=transfers[0].pin.ref;
      check(ref.from.run===run && ref.from.slot==='in' && canonicalJson(ref.artifact)===canonicalJson(artifact));
    }
    check(local.filter(p=>canonicalJson(p)===canonicalJson({machine,ref})).length===1);
    const bytes=privateBytes(artifactPath(site,run,ref.from.action,ref.from.slot,artifact.name),MANIFEST_LIMIT);
    check(bytes.length===artifact.bytes && hash(bytes)===artifact.sha256);
    const manifest=parseManifest(bytes,{...site,machine},from);
    check(manifest.generation===generation && manifest.versions.every(r=>r.version!==null));
    return original;
  });
  return {version:1,generation,run,parent,backups};
}
