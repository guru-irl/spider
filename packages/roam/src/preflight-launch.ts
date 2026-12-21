import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { gunzipSync } from "node:zlib";

export type FileDigest = { path: string; sha256: string };
export type DependencyDigest = FileDigest & { size: number; version?: string };
export type LaunchInput = {
  node: string;
  path: string;
  activeCli: string;
  stageDir: string;
  depsRoot: string;
  archivePath?: string;
  archiveSha256: string;
  deployPin?: { nodeSha256: string; nodeVersion: string; abi: string; activeSha256: string };
  expectedFiles?: readonly FileDigest[];
  expectedDeps?: readonly DependencyDigest[];
  role: "hub" | "box";
};
export type LaunchCheck = { ok: true; files: FileDigest[]; deps: DependencyDigest[] } | { ok: false; reason: string };
const MAX_BYTES = 256 * 1024 * 1024, MAX_FILES = 10_000;
// macOS may run code-signature and XProtect assessment on newly copied native addons.
const NATIVE_PROBE_TIMEOUT_MS = 20_000;
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const fail = (reason: string): LaunchCheck => ({ ok: false, reason });
function readBounded(path: string, max: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const a = fstatSync(fd); if (!a.isFile() || a.size > max) throw new Error();
    const bytes = Buffer.alloc(a.size); for (let n = 0; n < bytes.length;) { const got = readSync(fd, bytes, n, bytes.length - n, null); if (!got) throw new Error(); n += got; }
    const b = fstatSync(fd); if (a.size !== b.size || a.mtimeMs !== b.mtimeMs || a.ctimeMs !== b.ctimeMs) throw new Error();
    return bytes;
  } finally { closeSync(fd); }
}
function safeName(name: string): boolean {
  return !!name && name.length <= 4096 && !name.includes("\\") && !name.includes("\0") &&
    name.split("/").every(part => !!part && part !== "." && part !== "..");
}
function manifest(files: readonly FileDigest[]): FileDigest[] {
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) throw new Error();
  const paths = new Set<string>();
  const result = files.map(file => {
    if (!file || typeof file.path !== "string" || !safeName(file.path) || !/^[0-9a-f]{64}$/.test(file.sha256) || paths.has(file.path)) throw new Error();
    paths.add(file.path); return { path: file.path, sha256: file.sha256 };
  });
  return result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
function dependencyManifest(deps: readonly DependencyDigest[]): DependencyDigest[] {
  if (!Array.isArray(deps)) throw new Error();
  const byPath = new Map(deps.map(item => [item.path, item]));
  let total = 0;
  return manifest(deps).map(file => {
    const { size, version } = byPath.get(file.path)!;
    if (!Number.isSafeInteger(size) || size < 0 || (total += size) > MAX_BYTES ||
      version !== undefined && (typeof version !== "string" || !/^[A-Za-z0-9._+-]{1,128}$/.test(version))) throw new Error();
    return { ...file, size, ...(version === undefined ? {} : { version }) };
  });
}
function archiveFiles(path: string, digest: string): FileDigest[] {
  if (!isAbsolute(path) || !/^[0-9a-f]{64}$/.test(digest)) throw new Error();
  const archive = readBounded(path, MAX_BYTES);
  if (archive.length > MAX_BYTES || hash(archive) !== digest) throw new Error();
  const tar = gunzipSync(archive, { maxOutputLength: MAX_BYTES });
  const text = (b: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(b).replace(/\0.*$/s, "");
  const number = (b: Buffer) => { const s = text(b).trim(); if (!/^[0-7]+$/.test(s)) throw new Error(); return parseInt(s, 8); };
  const files: FileDigest[] = []; let offset = 0, paxPath: string | undefined, ended = false;
  while (offset + 512 <= tar.length) {
    const h = tar.subarray(offset, offset + 512); offset += 512;
    if (h.every(byte => byte === 0)) { ended = true; break; }
    let checksum = 0; for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : h[i];
    if (number(h.subarray(148, 156)) !== checksum) throw new Error();
    const size = number(h.subarray(124, 136)), end = offset + size;
    if (!Number.isSafeInteger(size) || end > tar.length || files.length > MAX_FILES) throw new Error();
    const data = tar.subarray(offset, end); offset += Math.ceil(size / 512) * 512;
    if (offset > tar.length) throw new Error();
    const type = h[156], prefix = text(h.subarray(345, 500));
    const name = paxPath ?? (prefix ? prefix + "/" : "") + text(h.subarray(0, 100)); paxPath = undefined;
    if (type === 120) {
      let i = 0;
      while (i < data.length) {
        const space = data.indexOf(32, i); if (space < 0) throw new Error();
        const lenText = data.subarray(i, space).toString("ascii");
        if (!/^[1-9][0-9]*$/.test(lenText)) throw new Error();
        const next = i + Number(lenText); if (next > data.length || next <= space + 2 || data[next - 1] !== 10) throw new Error();
        const entry = data.subarray(space + 1, next - 1), equal = entry.indexOf(61);
        if (equal < 1) throw new Error();
        const key = entry.subarray(0, equal).toString("ascii");
        if (key === "path") { if (paxPath !== undefined) throw new Error(); paxPath = new TextDecoder("utf-8", { fatal: true }).decode(entry.subarray(equal + 1)); }
        if (key === "size" || key === "linkpath") throw new Error();
        i = next;
      }
      continue;
    }
    const trimmed = type === 53 && name.endsWith("/") ? name.slice(0, -1) : name;
    if (trimmed !== "package" && (!trimmed.startsWith("package/") || !safeName(trimmed))) throw new Error();
    if (type === 53) { if (size !== 0) throw new Error(); continue; }
    if (type !== 0 && type !== 48 || !trimmed.startsWith("package/")) throw new Error();
    files.push({ path: trimmed.slice(8), sha256: hash(data) });
  }
  if (!ended || paxPath !== undefined || tar.subarray(offset).some(byte => byte !== 0)) throw new Error();
  return manifest(files);
}
function diskFiles(root: string, ownDeps = false): FileDigest[] {
  if (!isAbsolute(root) || !lstatSync(root).isDirectory()) throw new Error();
  const files: FileDigest[] = []; let total = 0, entries = 0;
  function walk(dir: string, depth = 0): void {
    if (depth > 128) throw new Error();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (ownDeps && dir === root && entry.name === "node_modules") continue;
      if (++entries > MAX_FILES) throw new Error();
      const file = join(dir, entry.name), stat = lstatSync(file);
      if (stat.isDirectory()) { const count = files.length; walk(file, depth + 1); if (count === files.length) throw new Error(); }
      else if (stat.isFile()) {
        total += stat.size; if (total > MAX_BYTES || files.length >= MAX_FILES) throw new Error();
        const bytes = readBounded(file, stat.size); if (bytes.length !== stat.size) throw new Error();
        files.push({ path: relative(root, file).split(sep).join("/"), sha256: hash(bytes) });
      } else throw new Error();
    }
  }
  walk(root); return manifest(files);
}
// Seal the installed package independently from the staged archive. Dependencies
// remain governed by the staged dependency root, not this package snapshot.
function installedFiles(root: string): FileDigest[] {
  const files: FileDigest[] = []; let total = 0, entries = 0;
  function walk(dir: string, depth: number): void {
    if (depth > 128) throw new Error();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (++entries > MAX_FILES) throw new Error();
      if (entry.name === "node_modules") continue;
      const file = join(dir, entry.name), stat = lstatSync(file);
      if (stat.isDirectory()) walk(file, depth + 1);
      else if (stat.isFile()) {
        total += stat.size; if (total > MAX_BYTES || files.length >= MAX_FILES) throw new Error();
        const bytes = readBounded(file, stat.size); if (bytes.length !== stat.size) throw new Error();
        files.push({ path: relative(root, file).split(sep).join("/"), sha256: hash(bytes) });
      } else if (!stat.isSymbolicLink()) throw new Error();
    }
  }
  walk(root, 0); return manifest(files);
}
// Node does not expose ACLs. An ACL may grant access despite these mode checks.
export function assertNotPlantable(paths: readonly { path: string; kind: "tree" | "node-dir" | "node-file" | "source-file" | "source-dir" }[]): void {
  if (typeof process.getuid !== "function") throw new Error();
  const uid = process.getuid();
  for (const { path: root, kind } of paths) {
    if (!isAbsolute(root)) throw new Error();
    const rootStat = lstatSync(root);
    let child = rootStat;
    for (let dir = dirname(root);;) {
      const stat = lstatSync(dir);
      const stickyOwnedEntry = (kind === "source-file" || kind === "source-dir") && (stat.mode & 0o1000) !== 0 && child.uid === uid;
      if (!stat.isDirectory() || stat.uid !== 0 && stat.uid !== uid || (stat.mode & 0o022) !== 0 && !stickyOwnedEntry) throw new Error();
      const parent = dirname(dir); if (parent === dir) break;
      child = stat; dir = parent;
    }
    if (kind === "source-file") {
      if (!rootStat.isFile() || rootStat.uid !== uid) throw new Error();
      continue;
    }
    let entries = 0;
    function walk(path: string, depth: number): void {
      if (++entries > MAX_FILES || depth > 128) throw new Error();
      const stat = lstatSync(path);
      if (kind === "tree" || kind === "source-dir" ? stat.uid !== uid : stat.uid !== uid && stat.uid !== 0) throw new Error();
      if (stat.isSymbolicLink() && kind === "tree" && depth > 0) {
        const target = readlinkSync(path), absolute = isAbsolute(target);
        if (absolute && target !== root && !target.startsWith(root + sep)) throw new Error();
        let current = absolute ? root : dirname(path);
        for (const part of (absolute ? target.slice(root.length) : target).split(sep)) {
          if (!part || part === ".") continue;
          current = part === ".." ? dirname(current) : join(current, part);
          if (current !== root && !current.startsWith(root + sep)) throw new Error();
          if (part !== ".." && lstatSync(current).isSymbolicLink()) throw new Error();
        }
      } else {
        if ((stat.mode & 0o022) !== 0) throw new Error();
        if (stat.isDirectory() && kind !== "node-file") {
          if (kind === "tree") for (const name of readdirSync(path)) walk(join(path, name), depth + 1);
        } else if (!stat.isFile() || kind === "node-dir" || kind === "source-dir" || kind === "tree" && depth === 0) throw new Error();
      }
    }
    walk(root, 0);
  }
}
const loadGuard = String.raw`
const fs=require('node:fs'), path=require('node:path'), moduleLoader=require('node:module');
const {createHash}=require('node:crypto'), {fileURLToPath}=require('node:url');
const config=JSON.parse(fs.readFileSync(process.env.SPIDER_PREFLIGHT_GUARD,'utf8'));
delete process.env.SPIDER_PREFLIGHT_GUARD; delete process.env.NODE_OPTIONS;
const records=new Map(), mismatch=Symbol('deps-digest'); let refused=false;
const expected=config.expected && new Map(config.expected.map(x=>[path.join(config.deps,x.path),x]));
const fixed=new Map(config.fixed.map(x=>[x.path,x]));
function verify(file) {
  try {
    const real=fs.realpathSync(file);
    if (real!==file) throw mismatch;
    const fixedRecord=fixed.get(real), dependency=real.startsWith(config.deps+path.sep);
    const record=fixedRecord || (dependency && expected && expected.get(real));
    if (!fixedRecord && (!dependency || expected && !record)) throw mismatch;
    const fd=fs.openSync(real,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    let bytes;
    try {
      const a=fs.fstatSync(fd); if (!a.isFile() || a.size>268435456) throw mismatch;
      bytes=Buffer.alloc(a.size); for (let n=0;n<bytes.length;) { const k=fs.readSync(fd,bytes,n,bytes.length-n,null); if(!k) throw mismatch; n+=k; }
      const b=fs.fstatSync(fd); if(a.size!==b.size || a.mtimeMs!==b.mtimeMs || a.ctimeMs!==b.ctimeMs) throw mismatch;
    } finally { fs.closeSync(fd); }
    const digest=createHash('sha256').update(bytes).digest('hex');
    if (record && (record.sha256!==digest || record.size!==undefined && record.size!==bytes.length)) throw mismatch;
    if (dependency && !fixedRecord) {
      const row={path:path.relative(config.deps,real).split(path.sep).join('/'),sha256:digest,size:bytes.length};
      const previous=records.get(row.path);
      if (previous && JSON.stringify(previous)!==JSON.stringify(row)) throw mismatch;
      records.set(row.path,row);
    }
  } catch { refused=true; throw mismatch; }
}
const load=moduleLoader._load;
moduleLoader._load=function(request,parent,isMain) {
  const resolved=moduleLoader._resolveFilename(request,parent,isMain);
  if (!moduleLoader.isBuiltin(resolved)) verify(resolved);
  return load.apply(this,arguments);
};
moduleLoader.registerHooks({
  resolve(specifier,context,next) {
    const result=next(specifier,context);
    if(result.url.startsWith('file:')) verify(fileURLToPath(result.url));
    else if(!result.url.startsWith('node:')) { refused=true; throw mismatch; }
    return result;
  },
  load(url,context,next) {
    if(url.startsWith('file:')) verify(fileURLToPath(url));
    else if(!url.startsWith('node:')) { refused=true; throw mismatch; }
    return next(url,context);
  },
});
delete require.cache[__filename];
process.on('exit',()=>{
  try { fs.writeFileSync(config.result,JSON.stringify({refused,records:[...records.values()]}),{mode:0o600,flag:'wx'}); }
  catch { process.exitCode=1; }
  if(refused) process.exitCode=1;
});
`;

const nativeProbe = String.raw`
const {createRequire}=require('node:module'), fs=require('node:fs'), path=require('node:path'), {createHash}=require('node:crypto');
const r=createRequire(process.argv[1]+'/package.json'), root=fs.realpathSync(process.argv[2]);
const inside=p=>fs.realpathSync(p).startsWith(root+path.sep);
function read(p) {
  const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const a=fs.fstatSync(fd); if (!a.isFile() || a.size>268435456) throw 0;
    const b=Buffer.alloc(a.size); for (let n=0;n<b.length;) { const k=fs.readSync(fd,b,n,b.length-n,null); if(!k) throw 0; n+=k; }
    const z=fs.fstatSync(fd); if (a.size!==z.size || a.mtimeMs!==z.mtimeMs || a.ctimeMs!==z.ctimeMs) throw 0;
    return b;
  } finally { fs.closeSync(fd); }
}
function packageInfo(p) {
  for (let d=path.dirname(fs.realpathSync(p)); inside(d); d=path.dirname(d)) {
    const f=path.join(d,'package.json');
    try { if (!fs.statSync(f).isFile()) continue; } catch { continue; }
    if (!inside(f)) throw 0;
    const bytes=read(f), json=JSON.parse(bytes.toString('utf8'));
    if (typeof json.name!=='string' || typeof json.version!=='string' || !/^[A-Za-z0-9._+-]{1,128}$/.test(json.version)) throw 0;
    return {file:fs.realpathSync(f),name:json.name,version:json.version};
  }
  throw 0;
}
function evidence(p,version) {
  p=fs.realpathSync(p); if (!inside(p)) throw 0;
  const bytes=read(p);
  return {path:path.relative(root,p).split(path.sep).join('/'),sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length,...(version===undefined?{}:{version})};
}
const expected=JSON.parse(fs.readFileSync(0,'utf8')), mismatch=Symbol('deps-digest');
function verifyExpected() {
  if (!expected) return;
  try {
    for (const file of expected) {
      const named=path.join(root,file.path), p=fs.realpathSync(named);
      if (p!==named || !inside(p)) throw 0;
      const bytes=read(p);
      if (bytes.length!==file.size || createHash('sha256').update(bytes).digest('hex')!==file.sha256) throw 0;
    }
  } catch { throw mismatch; }
}
function verifyRecorded(p) {
  if (expected && !expected.some(file=>path.join(root,file.path)===fs.realpathSync(p))) throw mismatch;
}
const loaded=[], jsLoaded=new Map(), moduleLoader=require('node:module'), loadNative=moduleLoader._extensions['.node'], loadJs=moduleLoader._extensions['.js'];
const loadModule=moduleLoader._load, {fileURLToPath}=require('node:url');
let refused=false;
function verifyLoad(resolved) {
  if (!expected) return;
  try {
    verifyRecorded(resolved);
    const record=expected.find(file=>path.join(root,file.path)===fs.realpathSync(resolved));
    const bytes=read(resolved);
    if (!record || bytes.length!==record.size || createHash('sha256').update(bytes).digest('hex')!==record.sha256) throw mismatch;
  } catch { refused=true; throw mismatch; }
}
moduleLoader._load=function(request,parent,isMain) {
  const resolved=moduleLoader._resolveFilename(request,parent,isMain);
  if (!moduleLoader.isBuiltin(resolved)) verifyLoad(resolved);
  return loadModule.apply(this,arguments);
};
if (expected) moduleLoader.registerHooks({
  resolve(specifier,context,next) {
    const result=next(specifier,context);
    if (result.url.startsWith('file:')) verifyLoad(fileURLToPath(result.url));
    else if (!result.url.startsWith('node:')) { refused=true; throw mismatch; }
    return result;
  },
  load(url,context,next) {
    if (url.startsWith('file:')) verifyLoad(fileURLToPath(url));
    else if (!url.startsWith('node:')) { refused=true; throw mismatch; }
    return next(url,context);
  },
});
moduleLoader._extensions['.js']=(mod,file)=>{
  const before=evidence(file), previous=jsLoaded.get(before.path);
  if (previous && JSON.stringify(previous)!==JSON.stringify(before)) throw expected?mismatch:0;
  loadJs(mod,file);
  if (JSON.stringify(before)!==JSON.stringify(evidence(file))) throw expected?mismatch:0;
  jsLoaded.set(before.path,before);
};
moduleLoader._extensions['.node']=(mod,file)=>{
  verifyExpected();
  if (!inside(file)) throw 0;
  const info=packageInfo(file), before=evidence(file,info.version);
  verifyRecorded(info.file); verifyRecorded(file);
  loadNative(mod,file); if (JSON.stringify(before)!==JSON.stringify(evidence(file,info.version))) throw 0;
  loaded.push({file:fs.realpathSync(file),before,manifest:evidence(info.file,info.version)});
};
let db, sqlite, binding;
try {
  const entry=r.resolve('better-sqlite3'); if (!inside(entry)) throw 0;
  sqlite=packageInfo(entry); if (sqlite.name!=='better-sqlite3') throw 0;
  verifyExpected(); verifyRecorded(sqlite.file); const D=r('better-sqlite3'); db=new D(':memory:');
  const native=Object.keys(require.cache).filter(p=>p.endsWith('.node'));
  if (native.length!==1 || path.basename(native[0])!=='better_sqlite3.node' || !inside(native[0])) throw 0;
  binding=native[0]; if (loaded.length!==1 || loaded[0].file!==fs.realpathSync(binding) || JSON.stringify(loaded[0].before)!==JSON.stringify(evidence(binding,sqlite.version)) || packageInfo(binding).file!==sqlite.file || db.prepare('SELECT 1 AS value').get().value!==1) throw 0;
} catch (error) { process.stdout.write(error===mismatch?'deps-digest':'native'); process.exit(1); }
try {
  const entry=r.resolve('sqlite-vec'); if (!inside(entry)) throw 0;
  const vec=packageInfo(entry); if (vec.name!=='sqlite-vec') throw 0;
  verifyExpected(); verifyRecorded(vec.file); const extension=r('sqlite-vec').getLoadablePath(); if (!inside(extension)) throw 0;
  const ext=packageInfo(extension), before=evidence(extension,ext.version);
  verifyExpected(); verifyRecorded(ext.file); verifyRecorded(extension); db.loadExtension(extension); db.exec('CREATE VIRTUAL TABLE v USING vec0(embedding float[4])');
  if (JSON.stringify(before)!==JSON.stringify(evidence(extension,ext.version)) || !Object.keys(require.cache).every(inside)) throw 0;
  const records=[evidence(sqlite.file,sqlite.version),...loaded.flatMap(item=>[item.manifest,item.before]),evidence(vec.file,vec.version),
    evidence(ext.file,ext.version),before];
  const byPath=new Map(records.map(row=>[row.path,row]));
  for (const row of [...jsLoaded.values(),...Object.keys(require.cache).map(p=>evidence(p))]) {
    const current=evidence(path.join(root,row.path)), prior=byPath.get(row.path);
    if (row.size!==current.size || row.sha256!==current.sha256 || prior && (prior.size!==row.size || prior.sha256!==row.sha256)) throw expected?mismatch:0;
    if (!prior) byPath.set(row.path,row);
  }
  const result=JSON.stringify([...byPath.values()]);
  // Publish only after queued imports and timers have drained.
  process.once('beforeExit',()=>{ if (refused) { process.stdout.write('deps-digest'); process.exitCode=1; } else process.stdout.write(result); });
} catch (error) { process.stdout.write(error===mismatch?'deps-digest':'vector'); process.exitCode=1; }
finally { db.close(); }
`;

function clearProbeAcl(paths: string[]): void {
  if (process.platform !== "darwin") return;
  for (let i = 0; i < paths.length; i += 32) {
    const batch = paths.slice(i, i + 32);
    const run = (program: string, flag: string) => {
      const result = spawnSync(program, [flag, ...batch], { env: { LC_ALL: "C" }, encoding: "utf8", timeout: 5000, maxBuffer: 512 * 1024 });
      if (result.status !== 0 || result.signal || result.error || result.stderr) throw Error("deps-permissions");
      return result.stdout;
    };
    run("/bin/chmod", "-N");
    const rows = run("/bin/ls", "-led").trimEnd().split("\n");
    if (rows.length !== batch.length || rows.some(row => !/^([-]rw-------|drwx------)@?\s/.test(row))) throw Error("deps-permissions");
  }
}

// Only the copy is passed to the loader. No path from the original tree is reopened by Node.
export async function withVerifiedProbe<T>(pkg: string, deps: string, files: readonly FileDigest[], rows: readonly DependencyDigest[],
  use: (copy: string) => Promise<T>): Promise<T> {
  const expected = manifest(files), locked = dependencyManifest(rows);
  if (deps !== join(pkg, "node_modules") || realpathSync(pkg) !== pkg || realpathSync(deps) !== deps ||
    expected.some(row => row.path.split("/")[0] === "node_modules")) throw Error("stage-digest");
  const verify = (root: string) => {
    if (JSON.stringify(diskFiles(root, true)) !== JSON.stringify(expected) ||
      JSON.stringify(diskFiles(join(root, "node_modules"))) !== JSON.stringify(manifest(locked))) throw Error("stage-digest");
  };
  verify(pkg);
  // A probe must not add entries to the worker being independently verified.
  const parent = dirname(pkg), box = basename(pkg) === "package" && /^[a-f0-9]{64}$/.test(basename(parent)) && basename(dirname(parent)) === "staged";
  const copy = mkdtempSync(join(box ? dirname(parent) : parent, ".probe-"));
  try {
    clearProbeAcl([copy]);
    const privateRoot = lstatSync(copy);
    if (realpathSync(copy) !== copy || !privateRoot.isDirectory() || privateRoot.uid !== process.getuid?.() ||
      (privateRoot.mode & 0o7777) !== 0o700) throw Error("deps-permissions");
    const made = new Set<string>();
    for (const row of [...expected, ...locked.map(file => ({ ...file, path: `node_modules/${file.path}` }))]) {
      const source = join(pkg, row.path), target = join(copy, row.path), st = lstatSync(source);
      if (realpathSync(source) !== source || !st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() ||
        (st.mode & 0o7777) !== 0o600 || "size" in row && st.size !== row.size) throw Error("stage-digest");
      const bytes = readBounded(source, MAX_BYTES);
      if (hash(bytes) !== row.sha256) throw Error("stage-digest");
      const dirs = [];
      for (let dir = dirname(target); dir !== copy && !made.has(dir); dir = dirname(dir)) dirs.unshift(dir);
      for (const dir of dirs) { mkdirSync(dir, { mode: 0o700 }); made.add(dir); }
      writeFileSync(target, bytes, { mode: 0o600, flag: "wx" }); made.add(target);
    }
    clearProbeAcl([...made]); verify(copy);
    return await use(copy);
  } finally { rmSync(copy, { recursive: true, force: true }); }
}

export async function probeLaunch(input: LaunchInput): Promise<LaunchCheck> {
  if (!input.deployPin) return launch(input);
  if (typeof input.node !== "string" || input.node.includes("=")) return fail("service-path");
  if (!input.expectedFiles || !input.expectedDeps) return fail("deps-digest");
  try {
    const pinned = structuredClone(input);
    return await withVerifiedProbe(pinned.stageDir, pinned.depsRoot, pinned.expectedFiles!, pinned.expectedDeps!,
      async stageDir => launch({ ...pinned, stageDir, depsRoot: join(stageDir, "node_modules") }));
  } catch { return fail("stage-digest"); }
}
async function launch(input: LaunchInput): Promise<LaunchCheck> {
  let node: string;
  try {
    if (!isAbsolute(input.node)) throw new Error();
    node = realpathSync(input.node); let found: string | undefined;
    for (const dir of input.path.split(delimiter)) {
      if (!isAbsolute(dir)) throw new Error();
      const candidate = join(dir, "node");
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) { found = realpathSync(candidate); break; }
      } catch { /* Continue the service PATH search. */ }
    }
    if (found !== node) throw new Error();
  } catch { return fail("service-path"); }
  let files: FileDigest[];
  try {
    if (!/^[0-9a-f]{64}$/.test(input.archiveSha256) || !input.archivePath && !input.expectedFiles) throw new Error();
    files = input.archivePath ? archiveFiles(input.archivePath, input.archiveSha256) : manifest(input.expectedFiles!);
    if (input.archivePath && input.expectedFiles && JSON.stringify(files) !== JSON.stringify(manifest(input.expectedFiles))) throw new Error();
    if (JSON.stringify(files) !== JSON.stringify(diskFiles(input.stageDir, !!input.deployPin))) throw new Error();
  } catch { return fail("stage-digest"); }
  let expectedDeps: DependencyDigest[] | undefined;
  try {
    if (!input.archivePath && !input.expectedDeps) throw new Error();
    if (input.expectedDeps) expectedDeps = dependencyManifest(input.expectedDeps);
  } catch { return fail("deps-digest"); }
  let stage: string, deps: string;
  try {
    stage = realpathSync(input.stageDir);
    const parent = dirname(stage);
    deps = input.deployPin ? join(stage, "node_modules") : basename(parent) === "node_modules" ? parent : basename(dirname(parent)) === "node_modules" ? dirname(parent) : join(parent, "node_modules");
    if (!isAbsolute(input.depsRoot) || !lstatSync(input.depsRoot).isDirectory() || realpathSync(input.depsRoot) !== deps) throw new Error();
  } catch { return fail("native"); }
  const dependenciesUnchanged = () => {
    try {
      for (const file of expectedDeps ?? []) {
        const named = join(deps, file.path), path = realpathSync(named);
        if (path !== named || !path.startsWith(deps + sep)) throw new Error();
        const bytes = readBounded(path, file.size);
        if (bytes.length !== file.size || hash(bytes) !== file.sha256) throw new Error();
      }
      return true;
    } catch { return false; }
  };
  if (!dependenciesUnchanged()) return fail("deps-digest");
  let active: string, activePackage: string, activeHash: string, activeFiles: FileDigest[];
  try {
    if (!isAbsolute(input.activeCli)) throw new Error();
    active = realpathSync(input.activeCli);
    activeHash = hash(readBounded(active, MAX_BYTES));
    if (input.deployPin && activeHash !== input.deployPin.activeSha256) throw Error();
    let dir = dirname(active);
    for (;;) {
      try { lstatSync(join(dir, "package.json")); break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const parent = dirname(dir); if (parent === dir) throw new Error();
      dir = parent;
    }
    activePackage = dir;
    activeFiles = installedFiles(activePackage);
    if (!activeFiles.some(file => join(activePackage, file.path) === active && file.sha256 === activeHash)) throw new Error();
  } catch { return fail("cli"); }
  const unchanged = () => { try { return JSON.stringify(files) === JSON.stringify(diskFiles(stage, !!input.deployPin)); } catch { return false; } };
  const installedUnchanged = () => { try { return JSON.stringify(activeFiles) === JSON.stringify(installedFiles(activePackage)); } catch { return false; } };
  // Hash once per probe. Recheck the same file before each spawn; a same-uid
  // replacement between this check and the OS opening Node remains possible.
  const runtimeIdentity = () => {
    const stat = lstatSync(node, { bigint: true });
    if (!stat.isFile() || realpathSync(node) !== node) throw Error();
    return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
  };
  let pinnedRuntime: string | undefined;
  const beforeChild = (): LaunchCheck | undefined => {
    try {
      const paths: { path: string; kind: "tree" | "node-dir" | "node-file" }[] = [
        { path: stage, kind: "tree" }, { path: deps, kind: "tree" }, { path: activePackage, kind: "tree" },
        { path: dirname(node), kind: "node-dir" }, { path: node, kind: "node-file" },
      ];
      // Node can resolve packages from node_modules at any ancestor of either CLI.
      const moduleRoots = new Set<string>();
      for (const start of [dirname(active), stage]) {
        for (let dir = start;;) {
          const candidate = join(dir, "node_modules");
          try { lstatSync(candidate); moduleRoots.add(candidate); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          const parent = dirname(dir); if (parent === dir) break;
          dir = parent;
        }
      }
      for (const path of moduleRoots) paths.push({ path, kind: "tree" });
      assertNotPlantable(paths);
    } catch { return fail("deps-permissions"); }
    if (!dependenciesUnchanged()) return fail("deps-digest");
    if (!unchanged()) return fail("stage-digest");
    try { if (hash(readBounded(active, MAX_BYTES)) !== activeHash) return fail("cli"); }
    catch { return fail("cli"); }
    if (!installedUnchanged()) return fail("deps-digest");
    return undefined;
  };
  // Node's permission model can add flags back to NODE_OPTIONS during spawn.
  if (process.permission) return fail("runtime");
  let home: string;
  try { home = mkdtempSync(join(tmpdir(), "spider-launch-")); } catch { return fail("runtime"); }
  try {
    if (input.deployPin) clearProbeAcl([home]);
    const global = join(home, "global"), agent = join(home, "agent"); mkdirSync(global); mkdirSync(agent);
    const preload = join(home, "guard.cjs");
    writeFileSync(preload, loadGuard, { mode: 0o600, flag: "wx" });
    const fixed = [...(input.deployPin ? [] : [{ path: active, sha256: activeHash }]), ...files.map(file => ({ path: join(stage, file.path), sha256: file.sha256 }))];
    const installed = activeFiles.map(file => ({ path: join(activePackage, file.path), sha256: file.sha256 }));
    const discovered = new Map<string, DependencyDigest>();
    let childNumber = 0;
    const failed = (result: { error?: Error; signal: NodeJS.Signals | null; status: number | null }) => !!result.error || !!result.signal || result.status !== 0;
    const run = (args: string[], stdin?: string, silent = false, timeout = 5000) => {
      const refusal = beforeChild(); if (refusal) return { refusal };
      const id = childNumber++, config = join(home, `guard-${id}.json`), output = join(home, `guard-${id}.result`);
      // Staged records take precedence if the installed and staged trees overlap.
      const allowed = args[0] === active ? [...installed, ...fixed] : fixed;
      writeFileSync(config, JSON.stringify({ deps, fixed: allowed, expected: expectedDeps ?? null, result: output }), { mode: 0o600, flag: "wx" });
      // This is our fixed preload, not an inherited Node startup hook. It removes
      // these two variables before the requested program starts.
      const env = { PATH: input.path, HOME: home, SPIDER_GLOBAL_ROOT: global, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_SUBAGENT_CHILD: "1", NODE_V8_COVERAGE: undefined,
        NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, SPIDER_PREFLIGHT_GUARD: config };
      if (input.deployPin) {
        if (pinnedRuntime === undefined) {
          pinnedRuntime = runtimeIdentity();
          if (node !== input.node || hash(readBounded(node, MAX_BYTES)) !== input.deployPin.nodeSha256) return { refusal: fail("runtime") };
        }
        if (runtimeIdentity() !== pinnedRuntime) return { refusal: fail("runtime") };
      }
      const result = spawnSync(node, args, { cwd: home, env, input: stdin, encoding: "utf8", stdio: silent ? "ignore" : "pipe", timeout, killSignal: "SIGKILL", maxBuffer: stdin === undefined ? 4096 : 64 * 1024 * 1024 });
      try {
        const report = JSON.parse(readBounded(output, MAX_BYTES).toString("utf8")) as { refused: boolean; records: DependencyDigest[] };
        if (typeof report.refused !== "boolean" || !Array.isArray(report.records) || report.refused) return { refusal: fail("deps-digest") };
        if (report.records.length) for (const row of dependencyManifest(report.records)) {
          const previous = discovered.get(row.path);
          if (previous && (previous.sha256 !== row.sha256 || previous.size !== row.size)) return { refusal: fail("deps-digest") };
          discovered.set(row.path, row);
        }
      } catch {
        // A child that was killed or failed to start cannot publish a report.
        if (!failed(result)) return { refusal: fail("deps-digest") };
      }
      return { result };
    };
    const runtimeRun = run(["-e", "process.stdout.write(JSON.stringify([process.execPath,process.versions.node,process.versions.modules]))"]);
    if (runtimeRun.refusal) return runtimeRun.refusal;
    const runtime = runtimeRun.result!;
    try {
      if (failed(runtime)) throw new Error();
      const [node, version, abi] = JSON.parse(runtime.stdout), [major, minor, patch] = version.split(".").map(Number);
      if (input.deployPin && (version !== input.deployPin.nodeVersion || abi !== input.deployPin.abi)) throw Error();
      if (realpathSync(node) !== realpathSync(input.node) || !(major > 22 || major === 22 && (minor > 19 || minor === 19 && patch >= 0))) throw new Error();
    } catch { return fail("runtime"); }
    const entries = [...(input.deployPin ? [] : [active]), join(stage, "dist/roam/cli.mjs"), ...(input.role === "box" ? [join(stage, "dist/roam/supervisor.mjs")] : [])];
    for (const file of entries) {
      const helpRun = run([file, "--help"], undefined, true);
      if (helpRun.refusal) return helpRun.refusal;
      if (failed(helpRun.result!)) return fail("cli");
      if (!unchanged()) return fail("stage-digest");
      if (!installedUnchanged()) return fail("deps-digest");
    }
    const nativeRun = run(["-e", nativeProbe, stage, deps], JSON.stringify(expectedDeps ?? null), false, NATIVE_PROBE_TIMEOUT_MS);
    if (nativeRun.refusal) return nativeRun.refusal;
    const native = nativeRun.result!;
    if (failed(native)) return fail(native.stdout === "deps-digest" ? "deps-digest" : native.stdout === "vector" ? "vector" : "native");
    let evidence: DependencyDigest[];
    try {
      const nativeEvidence = dependencyManifest(JSON.parse(native.stdout));
      for (const row of nativeEvidence) {
        const previous = discovered.get(row.path);
        if (previous && (previous.sha256 !== row.sha256 || previous.size !== row.size)) throw new Error();
        discovered.set(row.path, row);
      }
      evidence = dependencyManifest([...discovered.values()]);
    } catch { return fail("native"); }
    if (expectedDeps && !input.deployPin && JSON.stringify(expectedDeps) !== JSON.stringify(evidence)) return fail("deps-digest");
    if (!unchanged()) return fail("stage-digest");
    if (!installedUnchanged()) return fail("deps-digest");
    return { ok: true, files, deps: evidence };
  } catch { return fail("runtime"); }
  finally { rmSync(home, { recursive: true, force: true }); }
}
