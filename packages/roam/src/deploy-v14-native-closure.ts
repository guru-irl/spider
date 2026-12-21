import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type NativeClosureFile = { relPath:string; sha256:string; size:number };

/** Pinned v14 CJS resolution and package metadata, relative to the installed package root. */
export function nativeClosureRelPaths(platform:string,arch:string):string[] {
  if ((platform!=="linux" && platform!=="darwin") || (arch!=="x64" && arch!=="arm64")) throw Error("native-platform-unsupported");
  const base="node_modules/", better=`${base}better-sqlite3/`, vec=`${base}sqlite-vec-${platform}-${arch}/`;
  return [
    `${better}package.json`, `${better}build/Release/better_sqlite3.node`,
    ...["database.js","index.js","sqlite-error.js","util.js","methods/aggregate.js","methods/backup.js","methods/function.js",
      "methods/inspect.js","methods/pragma.js","methods/serialize.js","methods/table.js","methods/transaction.js","methods/wrappers.js"].map(file=>`${better}lib/${file}`),
    `${base}bindings/package.json`, `${base}bindings/bindings.js`, `${base}file-uri-to-path/package.json`, `${base}file-uri-to-path/index.js`,
    `${base}sqlite-vec/package.json`, `${base}sqlite-vec/index.cjs`, `${vec}package.json`, `${vec}vec0.${platform==="darwin" ? "dylib" : "so"}`,
  ].sort();
}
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

/** Shared by the Node probe and the standalone v14 loader. Pin each
 * ancestor up to the filesystem root, including those above the package. */
export function pinTrustedParents(path:string,reason:string):()=>void {
  const uid=process.getuid?.();
  if(uid===undefined || !isAbsolute(path) || resolve(path)!==path)throw Error(reason);
  const parents=new Map<string,BigIntStats>();
  for(let dir=dirname(path);;dir=dirname(dir)){
    const st=lstatSync(dir,{bigint:true});
    if(!st.isDirectory() || st.uid!==0n && st.uid!==BigInt(uid) || (st.mode&0o022n)!==0n || realpathSync(dir)!==dir)throw Error(reason);
    parents.set(dir,st);
    if(dir===dirname(dir))break;
  }
  return ()=>{
    for(const [dir,before] of parents){
      const st=lstatSync(dir,{bigint:true});
      if(st.dev!==before.dev || st.ino!==before.ino || st.mode!==before.mode || st.uid!==before.uid ||
        st.ctimeNs!==before.ctimeNs || realpathSync(dir)!==dir)throw Error(reason);
    }
  };
}

/** Hash an explicitly selected, sorted set of installed files without executing them.
 * The site snapshot must separately verify its installed-tree pin and ensure
 * the loader resolves exactly the approved list. This function cannot prove
 * that a supplied list contains every module the loader will use. */
export function hashNativeClosure(treeRoot:string,relPaths:readonly string[]):NativeClosureFile[] {
  if (typeof treeRoot!=="string" || !isAbsolute(treeRoot) || resolve(treeRoot)!==treeRoot || realpathSync(treeRoot)!==treeRoot ||
      !Array.isArray(relPaths) || !relPaths.length || relPaths.length>1024) fail();
  const recheck=pinTrustedParents(treeRoot,"unsafe-native-closure");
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
  recheck();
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

/** The policy's digest and installed-tree pin must already be approved and verified. */
export function verifyPolicyNativeClosure(policy:unknown,machine:string,platform:string,arch:string):void {
  const object=(value:unknown):value is Record<string,unknown>=>!!value && typeof value==="object" && !Array.isArray(value);
  if (typeof machine!=="string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(machine) ||
      !object(policy) || policy.v!==2 || !object(policy.machines) || !Object.hasOwn(policy.machines,machine) ||
      !object(policy.machines[machine])) throw Error("native-policy-invalid");
  const native=policy.machines[machine].native;
  if (!object(native) || Object.keys(native).sort().join(",")!=="files,tree" || typeof native.tree!=="string" || !Array.isArray(native.files))
    throw Error("native-policy-invalid");
  const wanted=nativeClosureRelPaths(platform,arch);
  if (native.files.length!==wanted.length || native.files.some((row,i)=>!object(row) || row.relPath!==wanted[i]))
    throw Error("native-policy-invalid");
  verifyNativeClosure(native.tree,native.files as NativeClosureFile[]);
}
