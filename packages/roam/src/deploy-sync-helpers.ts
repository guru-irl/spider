import {createHash} from 'node:crypto';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {isMachineId} from './machine-id';
import {strictFleetJson} from './deploy-wire';

export type SyncHelper={sha256:string;platform:'linux'|'darwin';arch:'x64'|'arm64';nodePath:string};
export type SyncHelpers=Readonly<Record<string,SyncHelper>>;
const hash=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
export function syncHelperPath({platform,arch,nodePath}:Omit<SyncHelper,'sha256'>):string {
  return `dist/roam/v14-sync/${platform}-${arch}-${hash(nodePath)}.mjs`;
}
export function validHelpers(value:unknown,machines:readonly string[]):value is SyncHelpers {
  if(!value || typeof value!=='object' || Array.isArray(value) || !machines.length || machines.length>256 ||
    new Set(machines).size!==machines.length || Object.keys(value).length!==machines.length)return false;
  const tuples=new Map<string,string>();
  for(const id of machines){
    if(!isMachineId(id) || !Object.hasOwn(value,id))return false;
    const pin=(value as SyncHelpers)[id];
    if(!pin || typeof pin!=='object' || Object.keys(pin).sort().join()!=='arch,nodePath,platform,sha256' ||
      typeof pin.sha256!=='string' || !/^[a-f0-9]{64}$/.test(pin.sha256) || !['darwin','linux'].includes(pin.platform) ||
      !['arm64','x64'].includes(pin.arch) || typeof pin.nodePath!=='string' || pin.nodePath.length>4096 || !isAbsolute(pin.nodePath) ||
      resolve(pin.nodePath)!==pin.nodePath || !pin.nodePath.endsWith('/node') || /[\x00-\x1f\x7f]/.test(pin.nodePath))return false;
    const key=syncHelperPath(pin);
    if(tuples.has(key) && tuples.get(key)!==pin.sha256)return false;
    tuples.set(key,pin.sha256);
  }
  return true;
}

type Runtime=Omit<SyncHelper,'sha256'>;
type HelperEntry=SyncHelper & {nodeSha256:string;file:string;size:number};
type HelpersDocument={v:1;source:{revision:string;treeSha256:string};helpers:HelperEntry[]};
const digest=(value:unknown)=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
function check(ok:unknown):asserts ok {if(!ok)throw Error('sync-helper');}
function keys(value:unknown,fields:string){return !!value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).sort().join()===fields;}
function select(bytes:Buffer,policy:Readonly<Record<string,Runtime>>,ids:readonly string[]){
  check(bytes.length>0 && bytes.length<=1048576 && Object.keys(policy).length===ids.length);
  const doc=strictFleetJson(bytes) as HelpersDocument;
  check(keys(doc,'helpers,source,v') && doc.v===1 && keys(doc.source,'revision,treeSha256') &&
    typeof doc.source.revision==='string' && /^[a-f0-9]{40}$/.test(doc.source.revision) && digest(doc.source.treeSha256) &&
    Array.isArray(doc.helpers) && doc.helpers.length>0 && doc.helpers.length<=ids.length);
  const entries=new Map<string,HelperEntry>(),names=new Set<string>();
  for(const row of doc.helpers){
    check(keys(row,'arch,file,nodePath,nodeSha256,platform,sha256,size') && digest(row.nodeSha256) && digest(row.sha256) &&
      typeof row.file==='string' && row.file.length<=2048 && !/[\x00-\x1f\x7f\\]/.test(row.file) &&
      !row.file.split('/').some(part=>!part || part==='.' || part==='..' || part==='node_modules') && !names.has(row.file) &&
      Number.isSafeInteger(row.size) && row.size>0 && row.size<=256*1024*1024 && typeof row.nodePath==='string');
    const key=syncHelperPath(row);check(!entries.has(key));entries.set(key,row);names.add(row.file);
  }
  const helper:Record<string,SyncHelper>={},selected:Record<string,HelperEntry>={};
  const used=new Set<string>();
  for(const id of ids){
    check(isMachineId(id) && Object.hasOwn(policy,id));
    const {platform,arch,nodePath}=policy[id],key=syncHelperPath(policy[id]),row=entries.get(key);
    check(row && row.platform===platform && row.arch===arch && row.nodePath===nodePath);
    used.add(key);selected[id]=row;helper[id]={platform,arch,nodePath,sha256:row.sha256};
  }
  check(used.size===entries.size && validHelpers(helper,ids));
  return {helper,helperManifestSha256:hash(bytes),selected};
}
export function selectSyncHelpers(bytes:Buffer,policy:Readonly<Record<string,Runtime>>,ids:readonly string[]):{helper:SyncHelpers;helperManifestSha256:string}{
  const {helper,helperManifestSha256}=select(bytes,policy,ids);return {helper,helperManifestSha256};
}

/** Resolve only paths in the approved release inventory, never a caller-selected executable. */
export function verifiedHelperEntries(value:SyncHelpers,ids:readonly string[],manifest:Buffer,expected:string,manifestSha:string,
  read:(path:string)=>Buffer):Readonly<Record<string,HelperEntry>> {
  check(validHelpers(value,ids) && hash(manifest)===expected && digest(manifestSha));
  const {entries}=strictFleetJson(manifest) as {entries:{path:string;sha256:string;size:number}[]};
  const indexes=entries.filter(row=>/(^|\/)v14-helpers\.json$/.test(row.path));
  check(indexes.length===1 && indexes[0].sha256===manifestSha && !indexes[0].path.split('/').some(p=>!p||p==='.'||p==='..'));
  const bytes=read(indexes[0].path);
  check(bytes.length===indexes[0].size && hash(bytes)===manifestSha);
  const {selected}=select(bytes,value,ids);
  const result:Record<string,HelperEntry>={};
  for(const id of ids){
    const row=selected[id],file=join(dirname(indexes[0].path),row.file);
    const matches=entries.filter(e=>e.path===file);
    check(matches.length===1 && matches[0].sha256===row.sha256 && matches[0].size===row.size && row.sha256===value[id].sha256);
    result[id]={...row,file};
  }
  return result;
}
export function verifySyncHelpers(value:SyncHelpers,ids:readonly string[],manifest:Buffer,expected:string,manifestSha:string,
  read:(path:string)=>Buffer):SyncHelpers {
  verifiedHelperEntries(value,ids,manifest,expected,manifestSha,read);return value;
}
