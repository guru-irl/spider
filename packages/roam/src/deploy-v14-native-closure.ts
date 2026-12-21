import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export type NativeClosureFile = { relPath:string; sha256:string; size:number };
const limit = 256n * 1024n * 1024n;
function fail():never { throw Error("unsafe-native-closure"); }
function same(a:BigIntStats,b:BigIntStats):boolean {
  return a.dev===b.dev && a.ino===b.ino && a.mode===b.mode && a.uid===b.uid && a.nlink===b.nlink &&
    a.size===b.size && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs;
}
function owned(stat:BigIntStats):boolean {
  return (stat.uid===0n || typeof process.getuid === "function" && stat.uid===BigInt(process.getuid())) && (stat.mode & 0o7022n)===0n;
}
function validPath(path:string):boolean {
  return !!path && !isAbsolute(path) && !/[\\\x00-\x1f\x7f]/.test(path) && path.split("/").every(part=>!!part && part!=="." && part!=="..");
}

/** Hash an explicitly selected, sorted set of installed files without executing them.
 * The site snapshot must separately verify its installed-tree pin and ensure
 * the loader resolves exactly the approved list. This function cannot prove
 * that a supplied list contains every module the loader will use. */
export function hashNativeClosure(treeRoot:string,relPaths:readonly string[]):NativeClosureFile[] {
  if (typeof treeRoot!=="string" || !isAbsolute(treeRoot) || resolve(treeRoot)!==treeRoot || realpathSync(treeRoot)!==treeRoot ||
      !Array.isArray(relPaths) || !relPaths.length || relPaths.length>1024) fail();
  const dirs = new Map<string,BigIntStats>();
  function directory(path:string):void {
    const stat=lstatSync(path,{bigint:true}), saved=dirs.get(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !owned(stat) || realpathSync(path)!==path || saved && !same(saved,stat)) fail();
    if (!saved) dirs.set(path,stat);
  }
  directory(treeRoot);
  let previous="";
  const result:NativeClosureFile[]=[];
  for (const relPath of relPaths) {
    if (typeof relPath!=="string" || !validPath(relPath) || relPath<=previous) fail();
    previous=relPath;
    const path=join(treeRoot,relPath), inside=relative(treeRoot,path);
    if (inside!==relPath || inside===".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) fail();
    let dir=treeRoot;
    for (const part of relPath.split("/").slice(0,-1)) { dir=join(dir,part); directory(dir); }
    const named=lstatSync(path,{bigint:true});
    if (!named.isFile() || named.isSymbolicLink() || named.nlink!==1n || !owned(named) || named.size>limit || realpathSync(path)!==path) fail();
    const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const before=fstatSync(fd,{bigint:true});
      if (!same(named,before)) fail();
      const hash=createHash("sha256"), block=Buffer.allocUnsafe(128*1024);
      let bytes=0;
      for (;;) {
        const count=readSync(fd,block,0,block.length,null);
        if (!count) break;
        bytes+=count;
        if (BigInt(bytes)>before.size) fail();
        hash.update(block.subarray(0,count));
      }
      const after=fstatSync(fd,{bigint:true}), current=lstatSync(path,{bigint:true});
      if (!same(before,after) || !same(after,current) || BigInt(bytes)!==before.size || realpathSync(path)!==path) fail();
      result.push({relPath,sha256:hash.digest("hex"),size:bytes});
    } finally {closeSync(fd);}
  }
  for (const [path,before] of dirs) {
    const after=lstatSync(path,{bigint:true});
    if (!same(before,after) || realpathSync(path)!==path) fail();
  }
  return result;
}

/** Check the approved exact file list and its content immediately before use. */
export function verifyNativeClosure(treeRoot:string,expected:readonly NativeClosureFile[]):void {
  if (!Array.isArray(expected) || !expected.length || expected.some(row=>!row || typeof row!=="object" || Array.isArray(row) ||
      Object.keys(row).sort().join(",")!=="relPath,sha256,size" || typeof row.relPath!=="string" ||
      typeof row.sha256!=="string" || !/^[a-f0-9]{64}$/.test(row.sha256) || !Number.isSafeInteger(row.size) || Object.is(row.size,-0) || row.size<0)) fail();
  const actual=hashNativeClosure(treeRoot,expected.map(row=>row.relPath));
  if (actual.some((row,i)=>row.sha256!==expected[i].sha256 || row.size!==expected[i].size)) throw Error("native-closure-mismatch");
}
