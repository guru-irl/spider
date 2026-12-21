import {legacyMacRoot,type MacIdentity} from './deploy-mac-pointer';
export {legacyMacRoot,legacyMacDestination,restoreMacPointer} from './deploy-mac-pointer';
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { canonicalJson } from "./deploy-wire";
import { executePublicationArtifacts, observePublicationReplacements, type InstallRef, type PublicationDriver, type PublicationResult, type ReplacementPorts } from "./deploy-box";
import type { Artifact, Request, Site } from "./deploy-wire";
import { assertNotPlantable } from "./preflight-launch";

function macDriver(driver: PublicationDriver): PublicationDriver {
  return { ...driver, async prepare(target, request, inputs, stage, materials, currentPlan) {
    if (!inputs.peers || !inputs.mac) throw Error("peer-outcomes-unverified");
    return driver.prepare(target, request, inputs, stage, materials, currentPlan);
  } };
}
export async function publishMacArtifacts(site: Site, q: Request, driver: PublicationDriver): Promise<PublicationResult> {
  if (site.role !== "hub") throw Error("install-input-invalid");
  return executePublicationArtifacts(site, q, macDriver(driver));
}
export async function observeMacReplacements(site: Site, q: Request, driver: PublicationDriver): Promise<{ journal: InstallRef; observation: InstallRef }> {
  if (site.role !== "hub") throw Error("install-input-invalid");
  return observePublicationReplacements(site, q, macDriver(driver));
}
export async function publishMac(site: Site, q: Request, driver: PublicationDriver): Promise<Artifact> {
  return (await publishMacArtifacts(site, q, driver)).claim;
}

export type InstalledEntry = { path: string; kind: "file"; sha256: string; mode: number; exec: boolean } |
  { path: string; kind: "symlink"; target: string };
export type PriorTree = { version: 1; entries: readonly InstalledEntry[] };
/** Entries must be checked against the previously approved installation, not just scanned from disk. */
export function verifyInstalledTree(root: string, tree: PriorTree, expectedSha256: string): string {
  const fail = (): never => { throw Error("installed-tree-unverified"); };
  const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode &&
    a.nlink === b.nlink && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
  if (!isAbsolute(root) || resolve(root) !== root || realpathSync(root) !== root || !/^[a-f0-9]{64}$/.test(expectedSha256) ||
      !tree || Object.keys(tree).sort().join() !== "entries,version" || tree.version !== 1 || !Array.isArray(tree.entries) ||
      !tree.entries.length || tree.entries.length > 50000 || digest(Buffer.from(canonicalJson(tree))) !== expectedSha256) return fail();
  const expected = new Map<string, InstalledEntry>(), dirs = new Set([""]);
  let previous = "", total = 0;
  for (const row of tree.entries) {
    if (!row || typeof row.path !== "string" || !row.path || row.path <= previous || row.path.startsWith("/") ||
        /[\\\x00-\x1f\x7f]/.test(row.path) || row.path.split("/").some((part: string) => !part || part === "." || part === "..") ||
        /^(?:\.git|\.pi|\.spider|sessions|settings\.json)(?:\/|$)/.test(row.path) ||
        /(?:^|\/)[^/]*\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$/i.test(row.path)) return fail();
    if (row.kind === "file") {
      if (Object.keys(row).sort().join() !== "exec,kind,mode,path,sha256" || !/^[a-f0-9]{64}$/.test(row.sha256) ||
          !Number.isInteger(row.mode) || row.mode < 0 || row.mode > 0o777 || (row.mode & 0o022) ||
          typeof row.exec !== "boolean" || row.exec !== !!(row.mode & 0o111)) return fail();
    } else if (row.kind === "symlink") {
      if (Object.keys(row).sort().join() !== "kind,path,target" || typeof row.target !== "string" || !row.target ||
          isAbsolute(row.target) || /[\x00-\x1f\x7f]/.test(row.target)) return fail();
    } else return fail();
    previous = row.path; expected.set(row.path, row);
    for (let dir = dirname(row.path); dir !== "."; dir = dirname(dir)) dirs.add(dir);
  }
  const observed: { path: string; stat: BigIntStats }[] = [];
  const uid = BigInt(process.getuid!());
  function walk(dir: string, prefix: string) {
    const before = lstatSync(dir, { bigint: true });
    if (!before.isDirectory() || before.uid !== uid || (before.mode & 0o022n) !== 0n || realpathSync(dir) !== dir) return fail();
    observed.push({ path: dir, stat: before });
    for (const name of readdirSync(dir)) {
      const path = join(dir, name), rel = prefix ? `${prefix}/${name}` : name, st = lstatSync(path, { bigint: true });
      if (st.uid !== uid) return fail();
      if (st.isDirectory()) { if (!dirs.delete(rel)) return fail(); walk(path, rel); continue; }
      const row = expected.get(rel);
      if (!row || st.nlink !== 1n) return fail();
      observed.push({ path, stat: st });
      if (row.kind === "symlink") {
        if (!st.isSymbolicLink() || readlinkSync(path) !== row.target) return fail();
        const target = realpathSync(path), inside = relative(root, target);
        if (!inside || inside === ".." || inside.startsWith("../") || isAbsolute(inside)) return fail();
      } else {
        if (!st.isFile() || (st.mode & 0o7777n) !== BigInt(row.mode) || st.size > 256n * 1024n * 1024n) return fail();
        total += Number(st.size); if (total > 1024 * 1024 * 1024) return fail();
        const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
        try {
          const opened = fstatSync(fd, { bigint: true }); if (!same(st, opened)) return fail();
          const bytes = readFileSync(fd);
          if (BigInt(bytes.length) !== st.size || digest(bytes) !== row.sha256 || bytes.subarray(0, 16).equals(Buffer.from("SQLite format 3\0")) ||
              !same(opened, fstatSync(fd, { bigint: true }))) return fail();
        } finally { closeSync(fd); }
      }
      expected.delete(rel);
    }
  }
  walk(root, ""); dirs.delete("");
  if (expected.size || dirs.size || observed.some(({ path, stat }) => !same(stat, lstatSync(path, { bigint: true })))) return fail();
  return expectedSha256;
}

/** Keep the v14 proof small even for a source checkout with a full dependency tree. */
export type LegacyMacTree = {version:14;packageDir:string;identity:MacIdentity;entries:{name:string;sha256:string}[]};
const hashTree=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
function rejectEntry(name:string):never {throw Error(`installed-tree-unverified:${JSON.stringify(name)}`);}

/** Never resolve links on disk: a link can lead into an opaque directory, even via another link. */
export function legacyMacTree(root:string):LegacyMacTree {
  if(root!==legacyMacRoot())throw Error('installed-tree-unverified');
  return legacyTree(root,true);
}

/** Include hoisted native dependencies. No machine-state exceptions on boxes. */
function legacyBoxRoot(pkg:string):string {
  if(!/^\/.*\/spider-releases\/[a-f0-9]{64}\/node_modules\/@guru-irl\/spider$/.test(pkg) ||
      realpathSync(pkg)!==pkg || !lstatSync(pkg).isDirectory())throw Error('installed-tree-unverified');
  return dirname(dirname(dirname(pkg)));
}
export function legacyBoxTree(pkg:string):LegacyMacTree {
  return legacyTree(legacyBoxRoot(pkg),false);
}
/** Read the broker leaf during the same walk whose directory hashes were approved.
 * Do not take a second, unbound sample as the expected script digest. */
export function legacyBrokerHash(role:Site['role'],pkg:string,approved:string):string {
  const mac=role==='hub',root=mac?legacyMacRoot():legacyBoxRoot(pkg);
  if(mac && pkg!==root)throw Error('installed-tree-unverified');
  const script=join(pkg,'dist/intercom/broker.mjs');
  let broker:string|undefined;
  const tree=legacyTree(root,mac,(file,hash)=>{if(file===script)broker=hash;});
  if(!broker || hashTree(tree)!==approved)throw Error('installed-tree-unverified');
  return broker;
}
function legacyTree(root:string,mac:boolean,leaf?:(file:string,hash:string)=>void):LegacyMacTree {
  if(realpathSync(root)!==root)throw Error('installed-tree-unverified');
  const uid=BigInt(process.getuid!()),entries:LegacyMacTree['entries']=[];
  const seen=new Map<string,BigIntStats>(),links=new Map<string,string>();
  let total=0;
  function walk(rel:string):string {
    const path=join(root,rel),stat=lstatSync(path,{bigint:true});
    if(stat.uid!==uid || seen.size>=50000 || rel.split('/').length>128)rejectEntry(rel);
    seen.set(rel,stat);
    if(stat.isSymbolicLink()){
      const target=readlinkSync(path);
      if(stat.nlink!==1n || !target || isAbsolute(target) || /[\x00-\x1f\x7f]/.test(target))rejectEntry(rel);
      links.set(rel,target);
      return hashTree({target});
    }
    if(stat.mode&0o7022n)rejectEntry(rel);
    const mode=Number(stat.mode&0o777n);
    if(stat.isDirectory()){
      const children:LegacyMacTree['entries']=[];
      for(const name of readdirSync(path).sort()){
        const child=rel?`${rel}/${name}`:name;
        if(mac && !rel && (name==='.git' || name==='.spider')){
          const opaque=lstatSync(join(root,name),{bigint:true});
          if(!opaque.isDirectory() || opaque.uid!==uid)rejectEntry(name);
          continue;
        }
        if(/^(?:\.git|\.spider|\.spider-deploy)$/i.test(name) || !rel && /^(?:\.pi|sessions|settings\.json)$/.test(name) ||
           /[\\\x00-\x1f\x7f]/.test(name) || /\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$/i.test(name))rejectEntry(child);
        children.push({name,sha256:walk(child)});
      }
      if(!rel)entries.push(...children);
      return hashTree({mode,children});
    }
    if(!stat.isFile() || stat.nlink!==1n || stat.size>256n*1024n*1024n || (total+=Number(stat.size))>1024*1024*1024)rejectEntry(rel);
    const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
    try {
      const opened=fstatSync(fd,{bigint:true});
      if(opened.dev!==stat.dev || opened.ino!==stat.ino || opened.ctimeNs!==stat.ctimeNs)rejectEntry(rel);
      const bytes=readFileSync(fd);
      if(BigInt(bytes.length)!==stat.size || bytes.subarray(0,16).equals(Buffer.from('SQLite format 3\0')))rejectEntry(rel);
      const sha256=createHash('sha256').update(bytes).digest('hex');
      leaf?.(path,sha256);
      return hashTree({mode,sha256});
    } finally {closeSync(fd);}
  }
  walk('');
  for(const [rel,target] of links){
    const stack=rel.split('/').slice(0,-1),pending=target.split('/');
    let hops=0;
    while(pending.length){
      const segment=pending.shift()!;
      if(!segment || segment==='.')continue;
      if(segment==='..'){if(!stack.pop())rejectEntry(rel);continue;}
      stack.push(segment);
      const key=stack.join('/'),stat=seen.get(key);
      if(!stat)rejectEntry(rel);
      if(stat.isSymbolicLink()){
        if(++hops>40)rejectEntry(rel);
        stack.pop();pending.unshift(...links.get(key)!.split('/'));
      }else if(pending.length && !stat.isDirectory())rejectEntry(rel);
    }
    if(!stack.length)rejectEntry(rel);
  }
  for(const [rel,before] of seen){
    const after=lstatSync(join(root,rel),{bigint:true});
    if(before.dev!==after.dev || before.ino!==after.ino || before.ctimeNs!==after.ctimeNs || before.mtimeNs!==after.mtimeNs ||
       before.size!==after.size || before.mode!==after.mode || before.uid!==after.uid || before.nlink!==after.nlink)rejectEntry(rel);
  }
  if(!entries.length)throw Error('installed-tree-unverified');
  const {dev,ino}=seen.get('')!;
  return {version:14,packageDir:root,identity:{dev:String(dev),ino:String(ino)},entries};
}
export function verifyLegacyMacTree(root:string,tree:LegacyMacTree,expectedSha256:string):string {
  if(tree?.version!==14 || tree.packageDir!==root || hashTree(tree)!==expectedSha256)throw Error('installed-tree-unverified');
  const actual=legacyMacTree(root);
  if(hashTree(actual)!==expectedSha256){
    const expected=new Map(tree.entries.map(row=>[row.name,row.sha256]));
    for(const row of actual.entries){
      if(expected.get(row.name)!==row.sha256)rejectEntry(row.name);
      expected.delete(row.name);
    }
    rejectEntry([...expected.keys()][0]??'manifest');
  }
  return expectedSha256;
}

export type DirectoryRename = { source: string; target: string; observe: "source" | "target"; sourceSha256: string };

/** digestTree must verify the complete tree and reject state-bearing or unmanaged files. */
export function localDirectoryRenames(renames: Readonly<Record<string, DirectoryRename>>,
    digestTree: (directory: string) => string): Pick<ReplacementPorts, "read" | "prepare"> {
  renames = structuredClone(renames);
  const digest = (value: string) => /^[a-f0-9]{64}$/.test(value);
  function get(name: string) {
    const row = renames[name];
    if (!Object.hasOwn(renames, name) || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(name) || !row ||
        !isAbsolute(row.source) || resolve(row.source) !== row.source || !isAbsolute(row.target) || resolve(row.target) !== row.target ||
        /[\x00-\x1f\x7f]/.test(row.source + row.target) || row.source === row.target || dirname(row.source) !== dirname(row.target) ||
        !(row.observe === "source" || row.observe === "target") || !digest(row.sourceSha256)) throw Error("install-input-invalid");
    return row;
  }
  function directory(path: string): BigIntStats {
    const st = lstatSync(path, { bigint: true });
    if (!st.isDirectory() || st.uid !== BigInt(process.getuid!()) || (st.mode & 0o022n) !== 0n || realpathSync(path) !== path) throw Error("unsafe-path");
    try { assertNotPlantable([{ path, kind: "node-dir" }]); } catch { throw Error("unsafe-path"); }
    return st;
  }
  function same(a: BigIntStats, b: BigIntStats) {
    return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
  }
  function inspect(path: string): string | null {
    const beforeParent = directory(dirname(path));
    if (!lstatSync(path, { throwIfNoEntry: false })) return null;
    const before = directory(path), sha = digestTree(path), after = directory(path), afterParent = directory(dirname(path));
    if (!digest(sha) || !same(before, after) || beforeParent.dev !== afterParent.dev || beforeParent.ino !== afterParent.ino) throw Error("evidence-conflict");
    return sha;
  }
  return {
    async read(name) {
      const row = get(name);
      return inspect(row[row.observe]);
    },
    async prepare(name, before, after) {
      const row = get(name), parent = directory(dirname(row.source)), source = directory(row.source);
      if (before !== (row.observe === "source" ? row.sourceSha256 : null) ||
          after !== (row.observe === "source" ? null : row.sourceSha256) ||
          inspect(row.source) !== row.sourceSha256 || inspect(row.target) !== null) throw Error("evidence-conflict");
      let pending = true;
      return {
        commit() {
          if (!pending || !same(source, directory(row.source)) || inspect(row.source) !== row.sourceSha256) throw Error("evidence-conflict");
          const now = directory(dirname(row.source));
          if (parent.dev !== now.dev || parent.ino !== now.ino || lstatSync(row.target, { throwIfNoEntry: false })) throw Error("evidence-conflict");
          renameSync(row.source, row.target); pending = false;
          const fd = openSync(dirname(row.target), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
          try { fsyncSync(fd); } finally { closeSync(fd); }
          if (inspect(row.target) !== row.sourceSha256 || inspect(row.source) !== null) throw Error("evidence-conflict");
        },
        abort() { pending = false; },
      };
    },
  };
}
