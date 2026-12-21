import {createHash} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,realpathSync} from 'node:fs';
import {readlink} from 'node:fs/promises';
import {join} from 'node:path';
import {processStartTime} from '../../subagents/src/process-identity';
import {privateBytes} from './fleet-observe';
import {isMachineId} from './machine-id';
import {releaseDigest} from './ledger-upgrade';
import {canonicalJson,strictFleetJson,type Site} from './deploy-wire';
import {type ManagerCommandPorts} from './maintenance-jobs';
import type {SnapshotFacts} from './deploy-snapshot';
import {isReleaseBuild} from './fleet-record';
import {publishedMarkerPath} from './deploy-publication-record';

export const sha=(v:Buffer|string):string=>createHash('sha256').update(v).digest('hex');
export function requireSite(ok:unknown,reason:string):asserts ok {if(!ok) throw Error(`trial-${reason}`);}
export function readSiteDocument(site:Site,run:string,name:string,digest?:string):unknown {
  requireSite(isMachineId(run) && site.runDir===join(site.root,'roam/deploy/runs') && /^[a-z][a-z0-9-]{0,63}$/.test(name),'record-path');
  let bytes:Buffer;
  try {
    const dir=join(site.runDir,run,'site');
    for(const path of [site.runDir,join(site.runDir,run),dir]){
      const st=lstatSync(path);
      requireSite(st.isDirectory() && st.uid===process.getuid?.() && (st.mode&0o7777)===0o700 && realpathSync(path)===path,'record-path');
    }
    bytes=privateBytes(join(dir,`${name}.json`),name==='log'?8*1024*1024:1024*1024);
  } catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT') throw Error(`trial-${name}-missing`);throw error;}
  requireSite(digest===undefined || sha(bytes)===digest,`${name}-mismatch`);
  const value=strictFleetJson(bytes);
  requireSite(bytes.equals(Buffer.from(canonicalJson(value))),`${name}-invalid`);
  return value;
}
export function installedBytes(path:string,max:number=256*1024*1024):Buffer{
  requireSite(realpathSync(path)===path,'install-path');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const a=fstatSync(fd,{bigint:true});
    requireSite(a.isFile() && a.nlink===1n && (a.uid===0n || a.uid===BigInt(process.getuid!())) && !(a.mode&0o7022n) && a.size>0n && a.size<=BigInt(max),'install-file');
    const bytes=readFileSync(fd),b=lstatSync(path,{bigint:true});
    requireSite(a.ino===b.ino && a.dev===b.dev && a.ctimeNs===b.ctimeNs && BigInt(bytes.length)===a.size,'install-changed');
    return bytes;
  } finally {closeSync(fd);}
}
export type HandlerPin={node:string;entry:string;nodeSha256:string;entrySha256:string};
export function verifyHandler(pin:HandlerPin,reached:Pick<HandlerPin,'node'|'entry'>):void{
  requireSite(reached?.node===pin.node && sha(installedBytes(reached.node,512*1024*1024))===pin.nodeSha256,'node-mismatch');
  requireSite(reached.entry===pin.entry && sha(installedBytes(reached.entry))===pin.entrySha256,'handler-mismatch');
}
export type ServiceIO={platform:'darwin'|'linux';uid:number;command(argv:readonly string[]):Promise<string>;link(path:string):Promise<string>;birth(pid:number):string|null|undefined};
export function serviceIO(manager:ManagerCommandPorts):ServiceIO {
  return {platform:manager.platform,uid:manager.uid,birth:processStartTime,link:readlink,async command(argv){
    const result=await manager.run(argv,undefined,5000);
    requireSite(result.code===0 && !result.stderr.length && result.stdout.length<=1048576,'manager-unavailable');
    return new TextDecoder('utf-8',{fatal:true}).decode(result.stdout);
  }};
}
export async function verifyServiceProcess(job:{label:string;pid:number;birth:string;node:string},io:ServiceIO):Promise<void>{
  requireSite(/^[a-zA-Z0-9][a-zA-Z0-9_.@:-]{0,254}$/.test(job.label) && Number.isSafeInteger(job.pid) && job.pid>0,'manager-invalid');
  const linux=io.platform==='linux';
  const text=await io.command(linux?['/usr/bin/systemctl','--user','show','--property=MainPID','--value',job.label]:['/bin/launchctl','print',`gui/${io.uid}/${job.label}`]);
  const ids=linux?[text.trim()]:[...text.matchAll(/^\tpid = (\d+)$/gm)].map(m=>m[1]);
  requireSite(ids.length===1 && ids[0]===String(job.pid) && io.birth(job.pid)===job.birth,'manager-mismatch');
  if(linux) requireSite(await io.link(`/proc/${job.pid}/exe`)===job.node,'process-mismatch');
  else {
    const files=await io.command(['/usr/sbin/lsof','-nP','-a','-p',String(job.pid),'-d','txt','-F0pfn']);
    const rows=files.split('\0').map(s=>s.replace(/^\n/,''));
    requireSite(rows[0]===`p${job.pid}` && rows[1]==='ftxt' && rows[2]===`n${job.node}` && rows.filter(s=>s.startsWith('p')).length===1,'process-mismatch');
  }
  requireSite(io.birth(job.pid)===job.birth,'process-changed');
}
export type InstalledPin={packageDir:string;treeSha256:string;archiveSha256:string;bundleSha256:string;publishedSha256?:string;handler:HandlerPin};
export function inspectLegacyInstall(site:Site,pin:InstalledPin,snapshot:SnapshotFacts,reached:Pick<HandlerPin,'node'|'entry'>):{treeSha256:string;build:readonly [string,string]}{
  const pkg=pin.packageDir,bundle=join(pkg,'dist/extension.js');
  requireSite(snapshot.activeCli===join(pkg,'dist/roam/cli.mjs') && sha(installedBytes(snapshot.activeCli))===snapshot.activeSha256,'cli-mismatch');
  if(site.role==='box'){
    const pointer=strictFleetJson(privateBytes(join(site.root,'roam/active-release.json'),16384));
    requireSite(pointer===pkg && /^[a-f0-9]{64}$/.test(pin.archiveSha256) && pkg.endsWith(`/spider-releases/${pin.archiveSha256}/node_modules/@guru-irl/spider`),'pointer-mismatch');
  } else {
    const marker=strictFleetJson(privateBytes(publishedMarkerPath(site),16384)) as Record<string,unknown>;
    const record=installedBytes(join(pkg,'.spider-deploy/published.json'),16*1024*1024);
    const publication=strictFleetJson(record) as Record<string,unknown>;
    requireSite(marker.machine===site.machine && marker.packageDir===pkg && marker.archiveSha256===pin.archiveSha256 && publication.archiveSha256===pin.archiveSha256 &&
      marker.recordSha256===pin.publishedSha256 && sha(record)===pin.publishedSha256 && typeof publication.manifest==='string' &&
      sha(publication.manifest)===marker.manifestSha256 && publication.manifestSha256===marker.manifestSha256,'publication-mismatch');
  }
  const bytes=installedBytes(bundle),header=bytes.subarray(0,16384).toString();
  const build=[...header.matchAll(/^\/\/ (SPIDER_BUILD_(?:ID|COMMIT)=[^\r\n]+)$/gm)].map(m=>m[1]);
  requireSite(build.length===2 && isReleaseBuild(build.join('\n')) && snapshot.activeBuild===build.join('\n') &&
    installedBytes(`${bundle}.ready`,4096).toString().trim()===build[0] && sha(bytes)===pin.bundleSha256,'build-mismatch');
  const treeSha256=releaseDigest(pkg);
  requireSite(treeSha256===pin.treeSha256,'tree-mismatch');
  verifyHandler(pin.handler,reached);
  return {treeSha256,build:[build[0],build[1]] as const};
}
