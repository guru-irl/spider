import {macLaunchRoot} from './deploy-mac-pointer';
import {legacyMacRoot,legacyMacTree,legacyBoxTree} from './deploy-mac';
import {nativeClosureRelPaths,hashNativeClosure} from './deploy-v14-native-closure';
import type {NativePolicy} from './deploy-native-policy';
import {privateBytes} from './fleet-observe';
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readApprovedPriorTree } from "./deploy-prior-tree";
import { publishedMarkerPath, readPublishedRecord, type ShimExpectation } from "./deploy-publication-record";
import { captureLegacyShim, inertNotice } from "./deploy-legacy-shim";
import { canonicalJson, strictFleetJson, type Site } from "./deploy-wire";
import { relevantManager } from './deploy-manager-relevance';
import type { DeployManagerPolicy } from "./deploy-ledger-policy";
import type { InstalledPin, ShimEvidence } from "./deploy-snapshot-facts";

export type RootObservation={path:string;dev:string;ino:string};
export type ProbeRunner=(argv:readonly string[],timeoutMs:number)=>Promise<{code:number;stdout:Buffer;stderr:Buffer}>;
export type StaticInspection={version:string;entry:string;entrySha256:string;node:string;nodeSha256:string;
  nodeVersion:string;exit:number;stdoutSha256:string};
const hash=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
type NodeVersionExecutor=(fd:number,timeoutMs:number,path:string)=>ReturnType<ProbeRunner>;
function executeNodeVersion(_fd:number,timeoutMs:number,path:string):ReturnType<ProbeRunner> {
  return new Promise(resolve=>{
    const child=spawn(path,["--version"],{env:{},stdio:["ignore","pipe","pipe"],timeout:timeoutMs,killSignal:"SIGKILL"});
    const stdout:Buffer[]=[],stderr:Buffer[]=[];let out=0,err=0,failed=false;
    child.stdout?.on("data",(chunk:Buffer)=>{out+=chunk.length;if(out<=128) stdout.push(chunk);else {failed=true;child.kill("SIGKILL");}});
    child.stderr?.on("data",(chunk:Buffer)=>{err+=chunk.length;if(err<=4096) stderr.push(chunk);else {failed=true;child.kill("SIGKILL");}});
    child.on("error",()=>{failed=true;});
    child.on("close",(code,signal)=>resolve({code:failed || signal || code===null ? -1 : code,stdout:Buffer.concat(stdout),stderr:Buffer.concat(stderr)}));
  });
}

/** Keep the file and its parent identities stable across the bounded version probe. */
export function pinnedNodeVersionRunner(expectedSha256:string,execute:NodeVersionExecutor=executeNodeVersion):ProbeRunner {
  return async(argv,timeoutMs)=>{
    if (!/^[a-f0-9]{64}$/.test(expectedSha256) || argv.length!==2 || !canonicalPath(argv[0]) || argv[1]!=="--version" ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>15000 || realpathSync(argv[0])!==argv[0]) throw Error("snapshot-node");
    const parents=()=>{
      const rows:{dev:bigint;ino:bigint;mode:bigint;uid:bigint;ctimeNs:bigint}[]=[];
      for(let dir=dirname(argv[0]);;) {
        const st=lstatSync(dir,{bigint:true});
        if (!st.isDirectory() || (st.uid!==0n && st.uid!==BigInt(process.getuid!())) || (st.mode&0o022n)!==0n || realpathSync(dir)!==dir)
          throw Error("snapshot-node");
        rows.push({dev:st.dev,ino:st.ino,mode:st.mode,uid:st.uid,ctimeNs:st.ctimeNs});
        const parent=dirname(dir);if(parent===dir) return rows;dir=parent;
      }
    };
    const directories=parents(),fd=openSync(argv[0],constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
    try {
      const before=fstatSync(fd,{bigint:true});
      if (!before.isFile() || before.nlink!==1n || (before.uid!==0n && before.uid!==BigInt(process.getuid!())) ||
          (before.mode&0o7022n)!==0n || (before.mode&0o111n)===0n || before.size<=0n || before.size>256n*1024n*1024n) throw Error("snapshot-node");
      const bytes=readFileSync(fd);
      if (BigInt(bytes.length)!==before.size || hash(bytes)!==expectedSha256) throw Error("snapshot-node");
      const result=await execute(fd,timeoutMs,argv[0]),after=fstatSync(fd,{bigint:true}),named=lstatSync(argv[0],{bigint:true});
      const later=parents();
      if (later.length!==directories.length || later.some((row,i)=>row.dev!==directories[i].dev || row.ino!==directories[i].ino ||
          row.mode!==directories[i].mode || row.uid!==directories[i].uid || row.ctimeNs!==directories[i].ctimeNs)) throw Error("snapshot-node");
      if (before.dev!==after.dev || before.ino!==after.ino || before.mode!==after.mode || before.nlink!==after.nlink ||
          before.size!==after.size || before.ctimeNs!==after.ctimeNs || before.mtimeNs!==after.mtimeNs ||
          before.dev!==named.dev || before.ino!==named.ino || before.ctimeNs!==named.ctimeNs || realpathSync(argv[0])!==argv[0]) throw Error("snapshot-node");
      return result;
    } finally {closeSync(fd);}
  };
}
async function probe(run:ProbeRunner,argv:readonly string[],cap:number) {
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    const result=await Promise.race([run(argv,15000),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error("snapshot-probe-timeout")),15000);})]);
    if (!result || !Number.isSafeInteger(result.code) || !Buffer.isBuffer(result.stdout) || !Buffer.isBuffer(result.stderr) ||
        result.stdout.length>cap || result.stderr.length>4096) throw Error("snapshot-probe");
    return result;
  } finally {if(timer) clearTimeout(timer);}
}
const canonicalPath=(value:unknown):value is string=>typeof value==="string" && value.length>1 && value.length<=4096 &&
  isAbsolute(value) && resolve(value)===value && !/[\x00-\x1f\x7f]/.test(value);

/** Observe directory identity; no observed value is treated as an approval. */
export function observeApprovedRoots(roots:readonly string[]):RootObservation[] {
  if (!Array.isArray(roots) || !roots.length || roots.length>4096 || new Set(roots).size!==roots.length || !roots.every(canonicalPath))
    throw Error("snapshot-roots");
  const observations=roots.map(path=>{
    const st=lstatSync(path,{bigint:true});
    if (!st.isDirectory() || st.isSymbolicLink() || st.ino<=0n || realpathSync(path)!==path) throw Error("snapshot-roots");
    return {path,dev:String(st.dev),ino:String(st.ino)};
  });
  for(const row of observations) {
    const st=lstatSync(row.path,{bigint:true});
    if (!st.isDirectory() || st.isSymbolicLink() || String(st.dev)!==row.dev || String(st.ino)!==row.ino || realpathSync(row.path)!==row.path)
      throw Error("snapshot-roots");
  }
  return observations;
}

/** Compare membership at the hub; later site work must recheck the identities. */
export function matchApprovedRoots(approved:readonly string[],observed:unknown):boolean {
  if (!Array.isArray(approved) || !approved.length || approved.length>4096 || !approved.every(canonicalPath) ||
      new Set(approved).size!==approved.length || !Array.isArray(observed) || observed.length!==approved.length) return false;
  const paths=new Set<string>(),expected=new Set(approved);
  for(const row of observed) {
    if (!row || typeof row!=="object" || Array.isArray(row) || Object.keys(row).sort().join()!=="dev,ino,path" ||
        !canonicalPath(row.path) || !expected.has(row.path) || paths.has(row.path) ||
        typeof row.dev!=="string" || !/^(0|[1-9][0-9]*)$/.test(row.dev) || row.dev.length>32 ||
        typeof row.ino!=="string" || !/^[1-9][0-9]*$/.test(row.ino) || row.ino.length>32) return false;
    paths.add(row.path);
  }
  return true;
}

/** A later site operation must recheck the snapshot identities before using roots. */
export function recheckApprovedRoots(roots:readonly RootObservation[]):void {
  if (!Array.isArray(roots) || !roots.every(row=>row && typeof row==="object")) throw Error("snapshot-roots");
  const paths=roots.map(row=>row.path);
  if (!matchApprovedRoots(paths,roots) || canonicalJson(observeApprovedRoots(paths))!==canonicalJson(roots)) throw Error("snapshot-roots");
}

export function observedFile(path:string,limit:number):Buffer {
  if (!canonicalPath(path) || realpathSync(path)!==path) throw Error("snapshot-installed");
  const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  try {
    const before=fstatSync(fd,{bigint:true});
    if (!before.isFile() || before.nlink!==1n || (before.uid!==0n && before.uid!==BigInt(process.getuid!())) ||
        (before.mode&0o7022n)!==0n || before.size<=0n || before.size>BigInt(limit)) throw Error("snapshot-installed");
    const bytes=readFileSync(fd),after=fstatSync(fd,{bigint:true}),named=lstatSync(path,{bigint:true});
    if (BigInt(bytes.length)!==before.size || before.dev!==after.dev || before.ino!==after.ino || before.ctimeNs!==after.ctimeNs ||
        before.mtimeNs!==after.mtimeNs || before.dev!==named.dev || before.ino!==named.ino || before.ctimeNs!==named.ctimeNs)
      throw Error("snapshot-installed");
    return bytes;
  } finally {closeSync(fd);}
}

type Base={node:string;nodeSha256:string;activeCli:string;activeSha256:string};
export type LegacyIdentity=Pick<StaticInspection,'version'|'nodeVersion'|'nodeSha256'|'entrySha256'> & {treeSha256:string};
export function legacyIdentity(pin:InstalledPin,inspection:StaticInspection):LegacyIdentity {
  const {version,nodeVersion,nodeSha256,entrySha256}=inspection;
  return {version,nodeVersion,nodeSha256,entrySha256,treeSha256:pin.treeSha256};
}

/** This resolver is only for the old side of a cut. A partial publication is never a v14 tree. */
export function priorPackage(site:Site):string|undefined {
  let pkg:string,root:string;
  if(site.role==='box'){
    const pointer=strictFleetJson(privateBytes(join(site.root,'roam/active-release.json'),16384));
    if(typeof pointer!=='string' || !canonicalPath(pointer) || !/\/spider-releases\/[a-f0-9]{64}\/node_modules\/@guru-irl\/spider$/.test(pointer))throw Error('snapshot-installed');
    pkg=pointer;root=dirname(dirname(dirname(pkg)));
  }else{
    if(lstatSync(publishedMarkerPath(site),{throwIfNoEntry:false}))return;
    pkg=root=legacyMacRoot();
  }
  if(lstatSync(join(root,'.spider-deploy'),{throwIfNoEntry:false}))return;
  for(const dir of [pkg,root]){
    const st=lstatSync(dir);
    if(!st.isDirectory() || st.uid!==process.getuid?.() || st.mode&0o022 || realpathSync(dir)!==dir)throw Error('snapshot-installed');
  }
  return pkg;
}
function legacyFiles(site:Site,pkg:string){
  if(priorPackage(site)!==pkg)throw Error('snapshot-installed');
  const platform=site.role==='box'?'linux':'darwin',paths=nativeClosureRelPaths(platform,process.arch);
  // npm --prefix can hoist the entire native closure. Never mix two roots.
  const nested=paths.some(p=>lstatSync(join(pkg,...p.split('/').slice(0,2)),{throwIfNoEntry:false}));
  const tree=site.role==='box' && !nested?dirname(dirname(dirname(pkg))):pkg;
  const native={tree,files:hashNativeClosure(tree,paths)};
  const packageBytes=observedFile(join(pkg,'package.json'),1048576);
  const cli=observedFile(join(pkg,'dist/roam/cli.mjs'),256*1024*1024);
  const bundleSha256=hash(observedFile(join(pkg,'dist/extension.js'),256*1024*1024));
  const identity={packageDir:pkg,packageSha256:hash(packageBytes),entrySha256:hash(cli),bundleSha256,native};
  return {packageBytes,cli,native,bundleSha256,identity};
}
async function inspect(base:Base,run:ProbeRunner,packageBytes:Buffer,cli:Buffer):Promise<StaticInspection>{
  const entry=base.activeCli;
  const metadata=strictFleetJson(packageBytes) as {name?:unknown;version?:unknown};
  if (!metadata || metadata.name!=="@guru-irl/spider" || typeof metadata.version!=="string" ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(metadata.version) || hash(cli)!==base.activeSha256 ||
      hash(observedFile(base.node,256*1024*1024))!==base.nodeSha256) throw Error("snapshot-installed");
  const reply=await probe(run,[base.node,"--version"],128);
  if (!reply || reply.code!==0 || !Buffer.isBuffer(reply.stdout) || !Buffer.isBuffer(reply.stderr) || reply.stdout.length>128 || reply.stderr.length ||
      !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\n$/.test(reply.stdout.toString("utf8"))) throw Error("snapshot-node");
  if(hash(observedFile(base.node,256*1024*1024))!==base.nodeSha256)throw Error('snapshot-node');
  return {version:metadata.version,entry,entrySha256:hash(cli),node:base.node,nodeSha256:base.nodeSha256,
    nodeVersion:reply.stdout.toString("utf8").trimEnd(),exit:reply.code,stdoutSha256:hash(reply.stdout)};
}

async function observeLegacy(site:Site,pkg:string,base:Base,run:ProbeRunner){
  if(base.activeCli!==join(pkg,'dist/roam/cli.mjs'))throw Error('snapshot-installed');
  const {packageBytes,cli,native,bundleSha256,identity}=legacyFiles(site,pkg);
  const inspection=await inspect(base,run,packageBytes,cli);
  if(canonicalJson(legacyFiles(site,pkg).identity)!==canonicalJson(identity))throw Error('snapshot-installed');
  const treeSha256=hash(Buffer.from(canonicalJson(site.role==='hub'?legacyMacTree(pkg):legacyBoxTree(pkg))));
  const pin:InstalledPin={packageDir:pkg,bundleSha256,treeSha256,legacy:{nativeRoot:native.tree,nativeSha256:hash(Buffer.from(canonicalJson(native)))},
    handler:{node:base.node,entry:base.activeCli,nodeSha256:base.nodeSha256,entrySha256:base.activeSha256}};
  return {pin,inspection,native};
}
export async function draftInstallation(site:Site,node:string,run?:ProbeRunner):Promise<{native:NativePolicy;legacy?:LegacyIdentity}>{
  const pkg=priorPackage(site);
  if(pkg){
    const activeCli=join(pkg,'dist/roam/cli.mjs'),nodeSha256=hash(observedFile(node,256*1024*1024));
    const activeSha256=hash(observedFile(activeCli,256*1024*1024));
    const {pin,inspection,native}=await observeLegacy(site,pkg,{node,nodeSha256,activeCli,activeSha256},run??pinnedNodeVersionRunner(nodeSha256));
    return {native,legacy:legacyIdentity(pin,inspection)};
  }
  const active=await readPublishedRecord(site),root=dirname(dirname(active.path));
  const tree=site.role==='hub'?root:join(root,'node_modules/@guru-irl/spider');
  const native={tree,files:hashNativeClosure(tree,nativeClosureRelPaths(site.role==='hub'?'darwin':'linux',process.arch))};
  const again=await readPublishedRecord(site);
  if(again.path!==active.path || !again.bytes.equals(active.bytes))throw Error('snapshot-installed');
  return {native};
}

/** Read the installed tree and execute only the pinned Node version command. */
export async function observeInstalled(site:Site,base:Base,run:ProbeRunner,expectedShim?:ShimExpectation):Promise<{pin:InstalledPin;inspection:StaticInspection}> {
  if (typeof run!=="function" || !/^[a-f0-9]{64}$/.test(base.nodeSha256) || !/^[a-f0-9]{64}$/.test(base.activeSha256)) throw Error("snapshot-installed");
  const prior=priorPackage(site);
  if(prior)return observeLegacy(site,prior,base,run);
  const published=await readPublishedRecord(site,expectedShim),tree=await readApprovedPriorTree(site,expectedShim),recordRoot=dirname(dirname(published.path));
  const packageDir=site.role==="hub" ? recordRoot : join(recordRoot,"node_modules/@guru-irl/spider");
  const entry=join(packageDir,"dist/roam/cli.mjs");
  if (base.activeCli!==entry) throw Error("snapshot-installed");
  const parsed=strictFleetJson(tree) as {entries:{kind:string;path:string;sha256?:string}[]};
  const file=(path:string,limit:number)=>{
    const bytes=observedFile(join(packageDir,path),limit),row=parsed.entries.find(item=>item.path===path);
    if (!row || row.kind!=="file" || row.sha256!==hash(bytes)) throw Error("snapshot-installed");
    return bytes;
  };
  const packageBytes=file("package.json",1024*1024),cli=file("dist/roam/cli.mjs",256*1024*1024),bundleBytes=file("dist/extension.js",256*1024*1024);
  const inspection=await inspect(base,run,packageBytes,cli);
  if (!(await readApprovedPriorTree(site,expectedShim)).equals(tree)) throw Error("snapshot-installed");
  const pin:InstalledPin={packageDir,treeSha256:hash(tree),archiveSha256:published.sha,bundleSha256:hash(bundleBytes),publishedSha256:hash(published.bytes),
    handler:{node:base.node,entry,nodeSha256:base.nodeSha256,entrySha256:hash(cli)}};
  return {pin,inspection};
}

function replaceExactlyOnce(value:string,from:string,to:string):string {
  const at=value.indexOf(from);
  if (at<0 || value.indexOf(from,at+from.length)!==-1) throw Error("snapshot-shim");
  return value.slice(0,at)+to+value.slice(at+from.length);
}

/** Recognize the installed active shim or the exact run-bound maintenance notice. */
export async function observeShimMode(site:Site,pin:InstalledPin,loader:string,approved?:{path:string;sha256:string},run?:string):Promise<ShimEvidence> {
  const observed=captureLegacyShim(loader);
  const expectedShim:ShimExpectation=run && observed.bytes.equals(inertNotice(run))?{mode:"inert",run}:{mode:"active"};
  if(pin.legacy){
    const pkg=priorPackage(site),again=captureLegacyShim(loader);
    if(pkg!==pin.packageDir || !approved || approved.path!==loader || approved.sha256!==observed.sha256 ||
        observed.dev!==again.dev || observed.ino!==again.ino || observed.mode!==again.mode || observed.sha256!==again.sha256 ||
        expectedShim.mode==='active' && !observed.bytes.toString().split('\n').includes(`  const bundle = ${JSON.stringify(join(pkg,'dist/extension.js'))};`))throw Error('snapshot-shim');
    return {mode:expectedShim.mode,path:loader,dev:observed.dev,ino:observed.ino,fileMode:observed.mode,sha256:observed.sha256};
  }
  const published=await readPublishedRecord(site,expectedShim),root=dirname(dirname(published.path));
  const packageDir=site.role==="hub" ? root : join(root,"node_modules/@guru-irl/spider");
  const tree=await readApprovedPriorTree(site,expectedShim);
  if (packageDir!==pin.packageDir || hash(tree)!==pin.treeSha256) throw Error("snapshot-shim");
  const parsed=strictFleetJson(tree) as {entries:{kind:string;path:string;sha256?:string}[]};
  if (expectedShim.mode==="active") {
    const template=observedFile(join(packageDir,"scripts/package-extension.ts"),1024*1024);
    const entry=parsed.entries.find(row=>row.path==="scripts/package-extension.ts");
    // Other templates remain unclassified until their generated mode is verified.
    const supported="985ef9fafaed363accea72e5e1024f8689d50b063174e3e01ab334a991873002";
    if (!entry || entry.kind!=="file" || entry.sha256!==hash(template) || entry.sha256!==supported) throw Error("snapshot-shim");
    const decode=new TextDecoder("utf-8",{fatal:true}),bundle=join(site.role==="hub"?macLaunchRoot(packageDir):packageDir,"dist/extension.js");
    let expected=decode.decode(template);
    expected=replaceExactlyOnce(expected,"// spider PACKAGE shim, generated from scripts/extension-shim.mjs.","// spider STABLE shim, generated from scripts/extension-shim.mjs.");
    expected=replaceExactlyOnce(expected,'  const bundle = fileURLToPath(new URL("../dist/extension.js", import.meta.url));',`  const bundle = ${JSON.stringify(bundle)};`);
    expected=replaceExactlyOnce(expected,'selectFirstBox(bundle, entry, "PACKAGE", layout, mapsPath, piVersion)','selectFirstBox(bundle, entry, "STABLE", layout, mapsPath, piVersion)');
    expected=replaceExactlyOnce(expected,'selectNativeOnly(bundle, entry, "PACKAGE", mapsPath, prior)','selectNativeOnly(bundle, entry, "STABLE", mapsPath, prior)');
    if (!observed.bytes.equals(Buffer.from(expected))) throw Error("snapshot-shim");
  }
  const name=relative(packageDir,loader);
  const inside=!!name && !isAbsolute(name) && name!==".." && !name.startsWith(`..${sep}`);
  const shimEntry=inside ? parsed.entries.find(row=>row.path===name.split(sep).join("/")) : undefined;
  if (inside ? !shimEntry || shimEntry.kind!=="file" || shimEntry.sha256!==observed.sha256 :
      !approved || approved.path!==loader || approved.sha256!==observed.sha256) throw Error("snapshot-shim");
  const {mode}=expectedShim;
  if (!(await readApprovedPriorTree(site,expectedShim)).equals(tree)) throw Error("snapshot-shim");
  const again=captureLegacyShim(loader);
  if (observed.dev!==again.dev || observed.ino!==again.ino || observed.mode!==again.mode || observed.sha256!==again.sha256) throw Error("snapshot-shim");
  return {mode,path:loader,dev:observed.dev,ino:observed.ino,fileMode:observed.mode,sha256:observed.sha256,
    ...(inside?{tree:tree.toString("utf8")}:{})};
}

export type ManagerInventoryObservation={platform:"darwin"|"linux";uid:number;route:{coreId:string;socket:string};listed:string[];
  units:{id:string;loaded:boolean;active:boolean;pid:number|null;fragment:string;unitFileState:string}[]};
const managerId=(value:unknown):value is string=>typeof value==="string" && /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(value);
const routeValid=(route:{coreId:string;socket:string})=>!!route && typeof route==="object" && !Array.isArray(route) &&
  Object.keys(route).sort().join()==="coreId,socket" && typeof route.coreId==="string" &&
  /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(route.coreId) && canonicalPath(route.socket);

/** The route must come from an independent site observation, never from policy. */
export async function observeManagerInventory(platform:"darwin"|"linux",uid:number,expected:readonly DeployManagerPolicy[],
  route:{coreId:string;socket:string},run:ProbeRunner,agents?:string,attempt?:string):Promise<ManagerInventoryObservation> {
  if ((platform!=="darwin" && platform!=="linux") || !Number.isSafeInteger(uid) || uid<0 || !Array.isArray(expected) || !expected.length ||
      expected.length>4096 || !routeValid(route) || typeof run!=="function" ||
      expected.some(row=>!managerId(row.id) || row.kind!==(platform==="darwin"?"launchd":"systemd") ||
        platform==="linux" && !/\.(?:service|socket|target|timer|path|mount|automount|slice|scope)$/.test(row.id))) throw Error("snapshot-managers");
  const ids=new Set(expected.map(row=>row.id));
  if (ids.size!==expected.length) throw Error("snapshot-managers");
  const command=async(argv:readonly string[])=>{
    const reply=await probe(run,argv,128*1024);
    if (reply.code!==0 || reply.stderr.length) throw Error("snapshot-managers");
    return new TextDecoder("utf-8",{fatal:true}).decode(reply.stdout);
  };
  const mac=platform==="darwin",ctl=mac?["/bin/launchctl"]:["/usr/bin/systemctl","--user"],listed=new Set<string>();
  for(const verb of mac?["list"]:["list-unit-files","list-units"]) {
    const text=await command(mac?[...ctl,verb]:[...ctl,verb,"--all","--no-legend","--no-pager","--plain","--full"]);
    const lines=text.split(/\r?\n/).filter(line=>line.trim());
    if (mac && !/^PID\s+Status\s+Label$/.test(lines.shift()?.trim() ?? "")) throw Error("snapshot-managers");
    for(const line of lines) {
      const fields=line.trim().split(/\s+/),id=fields[mac?2:0];
      if (!id || !relevantManager(platform,id,ids)) {
        if(fields.some(field=>relevantManager(platform,field,ids))) throw Error('snapshot-managers');
        continue;
      }
      if (fields.length<(mac?3:2) || mac && fields.length!==3 || !managerId(id)) throw Error("snapshot-managers");
      listed.add(id);
    }
  }
  const registered=new Set(listed),files=new Map<string,string>();
  const disabled=new Map<string,boolean>();
  if (mac) {
    const text=await command([...ctl,"print-disabled",`gui/${uid}`]),lines=text.split(/\r?\n/).filter(line=>line.trim());
    if (lines.shift()?.trim()!=="disabled services = {" || lines.pop()?.trim()!=="}") throw Error("snapshot-managers");
    for(const line of lines) {
      const raw=/^\s*"([^"]*)"/.exec(line)?.[1];
      if (!raw) {
        if (/^\s*"com\.spider\./.test(line) || [...ids].some(id=>line.trimStart().startsWith(`"${id}`))) throw Error("snapshot-managers");
        continue;
      }
      if (!relevantManager(platform,raw,ids)) continue;
      const match=/^\s*"([A-Za-z0-9][A-Za-z0-9_.@:-]{0,254})"\s*=>\s*(enabled|disabled)\s*$/.exec(line);
      if (!match || disabled.has(match[1])) throw Error("snapshot-managers");
      disabled.set(match[1],match[2]==="disabled");
      listed.add(match[1]);
    }
    if (!canonicalPath(agents)) throw Error("snapshot-managers");
    const dir=lstatSync(agents,{throwIfNoEntry:false});
    if (dir) {
      if (!dir.isDirectory() || realpathSync(agents)!==agents) throw Error("snapshot-managers");
      const names=readdirSync(agents).filter(name=>name.endsWith('.plist') && relevantManager(platform,name.slice(0,-6),ids));
      if (names.length>4096) throw Error("snapshot-managers");
      for(const name of names) {
        const file=join(agents,name),identity=lstatSync(file,{bigint:true});
        if (!identity.isFile() || identity.uid!==BigInt(process.getuid!())) throw Error("snapshot-managers");
        const before=observedFile(file,1048576);
        const id=(await command(["/usr/bin/plutil","-extract","Label","raw","-o","-","--",file])).replace(/\n$/,"");
        const after=lstatSync(file,{bigint:true});
        if (!before.equals(observedFile(file,1048576)) || after.dev!==identity.dev || after.ino!==identity.ino || after.uid!==identity.uid ||
            !managerId(id) || `${id}.plist`!==name || files.has(id)) throw Error("snapshot-managers");
        files.set(id,file);listed.add(id);
      }
    }
    // The run's own transient launchd job is not an installed restarter.
    const owner=`com.spider.deploy.${attempt}`;
    if (attempt && registered.has(owner) && !files.has(owner) && !disabled.has(owner)) listed.delete(owner);
  }
  const units:ManagerInventoryObservation["units"]=[];
  for(const row of expected) {
    if (mac) {
      const file=files.get(row.id);
      if (!registered.has(row.id)) {
        if (file) units.push({id:row.id,loaded:false,active:false,pid:null,fragment:file,unitFileState:disabled.get(row.id)?"disabled":"dormant"});
        continue;
      }
      const target=`gui/${uid}/${row.id}`,text=await command([...ctl,"print",target]);
      if (!text.startsWith(`${target} = {`)) throw Error("snapshot-managers");
      const fields:Record<string,string>={};
      for(const [,key,value] of text.matchAll(/^\s*(path|state|pid) = (.+)$/gm)) {
        if (Object.hasOwn(fields,key)) throw Error("snapshot-managers");fields[key]=value.trim();
      }
      if (!["running","waiting","not running"].includes(fields.state) || !canonicalPath(fields.path) || file && fields.path!==file) throw Error("snapshot-managers");
      const pid=fields.pid===undefined?null:Number(fields.pid),active=fields.state==="running";
      if (active ? !Number.isSafeInteger(pid) || Number(pid)<1 : pid!==null) throw Error("snapshot-managers");
      units.push({id:row.id,loaded:true,active,pid,fragment:fields.path,unitFileState:disabled.get(row.id)?"disabled":"loaded"});
    } else {
      const text=await command([...ctl,"show",row.id,"-p","Id,LoadState,ActiveState,MainPID,FragmentPath,UnitFileState"]);
      const fields:Record<string,string>={};
      for(const line of text.split(/\r?\n/).filter(Boolean)) {
        const at=line.indexOf("="),key=line.slice(0,at);
        if (at<1 || Object.hasOwn(fields,key)) throw Error("snapshot-managers");fields[key]=line.slice(at+1);
      }
      if (Object.keys(fields).sort().join()!=="ActiveState,FragmentPath,Id,LoadState,MainPID,UnitFileState" || fields.Id!==row.id ||
          !["active","inactive"].includes(fields.ActiveState) || !/^(?:0|[1-9][0-9]*)$/.test(fields.MainPID)) throw Error("snapshot-managers");
      const pid=Number(fields.MainPID);
      if (!Number.isSafeInteger(pid)) throw Error("snapshot-managers");
      units.push({id:row.id,loaded:fields.LoadState==="loaded",active:fields.ActiveState==="active",pid:pid||null,
        fragment:fields.FragmentPath,unitFileState:fields.UnitFileState});
    }
  }
  return {platform,uid,route:structuredClone(route),listed:[...listed].sort(),units};
}

/** Compare observations to independently authenticated expected manager identities. */
export function matchManagerInventory(expected:readonly DeployManagerPolicy[],observed:ManagerInventoryObservation):boolean {
  if (!observed || typeof observed!=="object" || Array.isArray(observed) || Object.keys(observed).sort().join()!=="listed,platform,route,uid,units" ||
      (observed.platform!=="darwin" && observed.platform!=="linux") || !Number.isSafeInteger(observed.uid) || observed.uid<0 ||
      !Array.isArray(expected) || !expected.length || !Array.isArray(observed.units) || !Array.isArray(observed.listed) ||
      observed.units.length!==expected.length || observed.listed.length!==expected.length || !routeValid(observed.route) ||
      !observed.listed.every(managerId) || observed.units.some(unit=>!unit || typeof unit!=="object" || Array.isArray(unit) ||
        Object.keys(unit).sort().join()!=="active,fragment,id,loaded,pid,unitFileState" || !managerId(unit.id) ||
        typeof unit.loaded!=="boolean" || typeof unit.active!=="boolean" || typeof unit.fragment!=="string" || typeof unit.unitFileState!=="string")) return false;
  const ids=expected.map(row=>row.id).sort();
  if (new Set(ids).size!==ids.length || canonicalJson([...observed.listed].sort())!==canonicalJson(ids)) return false;
  return expected.every(row=>{
    const matches=observed.units.filter(unit=>unit.id===row.id),unit=matches[0];
    if(matches.length!==1)return false;
    if(row.action==='leave'){
      if(row.baseline!=='disabled' || unit.unitFileState!=='disabled' || unit.active || unit.pid!==null ||
        observed.platform==='darwin' && unit.loaded)return false;
    }else if(row.id==='com.spider.roam.hub-v0' && (!unit.loaded || !unit.active || unit.unitFileState!=='loaded'))return false;
    else if(row.baseline==='enabled' && (observed.platform==='linux'?unit.unitFileState!=='enabled':unit.unitFileState!=='loaded'))return false;
    return row.kind===(observed.platform==="darwin"?"launchd":"systemd") && row.owner===observed.uid &&
      canonicalJson(row.route)===canonicalJson(observed.route) && canonicalPath(unit.fragment) &&
      (unit.active ? Number.isSafeInteger(unit.pid) && Number(unit.pid)>0 ||
        observed.platform==="linux" && !row.id.endsWith(".service") && unit.pid===null : unit.pid===null) &&
      (observed.platform==="darwin" ? (row.action==='leave' || (unit.loaded ? unit.unitFileState==="loaded" : !unit.active && unit.unitFileState==="dormant")) : unit.loaded &&
        ["enabled","disabled","static","indirect","generated","linked","enabled-runtime","linked-runtime","alias"].includes(unit.unitFileState));
  });
}
