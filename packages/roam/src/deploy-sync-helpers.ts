import {createHash} from 'node:crypto';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {isMachineId} from './machine-id';
import {strictFleetJson} from './deploy-wire';

export type SyncHelper={nativeFrom:'policy';sha256:string;platform:'linux'|'darwin';arch:'x64'|'arm64';nodePath:string};
export type SyncHelpers=Readonly<Record<string,SyncHelper>>;
const hash=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
export function validHelpers(value:unknown,machines:readonly string[]):value is SyncHelpers {
  if(!value || typeof value!=='object' || Array.isArray(value) || !machines.length || machines.length>256 ||
    new Set(machines).size!==machines.length || Object.keys(value).length!==machines.length)return false;
  let shared:string|undefined;
  for(const id of machines){
    if(!isMachineId(id) || !Object.hasOwn(value,id))return false;
    const pin=(value as SyncHelpers)[id];
    if(!pin || typeof pin!=='object' || Object.keys(pin).sort().join()!=='arch,nativeFrom,nodePath,platform,sha256' || pin.nativeFrom!=='policy' ||
      typeof pin.sha256!=='string' || !/^[a-f0-9]{64}$/.test(pin.sha256) || !['darwin','linux'].includes(pin.platform) ||
      !['arm64','x64'].includes(pin.arch) || typeof pin.nodePath!=='string' || pin.nodePath.length>4096 || !isAbsolute(pin.nodePath) ||
      resolve(pin.nodePath)!==pin.nodePath || !pin.nodePath.endsWith('/node') || /[\x00-\x1f\x7f]/.test(pin.nodePath))return false;
    if(shared!==undefined && shared!==pin.sha256)return false;
    shared=pin.sha256;
  }
  return true;
}

type Runtime=Pick<SyncHelper,'platform'|'arch'|'nodePath'>;
type HelperEntry=SyncHelper & {file:string;size:number};
type HelpersDocument={v:2;source:{revision:string;treeSha256:string};js:{file:string;size:number;sha256:string};
  helpers:(Runtime & {machine?:string;nativeFrom:'policy'})[]};
const digest=(value:unknown)=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
function check(ok:unknown):asserts ok {if(!ok)throw Error('sync-helper');}
function keys(value:unknown,fields:string){return !!value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).sort().join()===fields;}
function select(bytes:Buffer,policy:Readonly<Record<string,Runtime>>,ids:readonly string[]){
  check(bytes.length>0 && bytes.length<=1048576 && Object.keys(policy).length===ids.length);
  const doc=strictFleetJson(bytes) as HelpersDocument;
  check(keys(doc,'helpers,js,source,v') && doc.v===2 && keys(doc.source,'revision,treeSha256') &&
    typeof doc.source.revision==='string' && /^[a-f0-9]{40}$/.test(doc.source.revision) && digest(doc.source.treeSha256) &&
    keys(doc.js,'file,sha256,size') && doc.js.file==='v14-sync.mjs' && digest(doc.js.sha256) &&
    Number.isSafeInteger(doc.js.size) && doc.js.size>0 && doc.js.size<=256*1024*1024 &&
    Array.isArray(doc.helpers) && doc.helpers.length>0 && doc.helpers.length<=ids.length);
  for(const row of doc.helpers){
    check((keys(row,'arch,nativeFrom,nodePath,platform') || keys(row,'arch,machine,nativeFrom,nodePath,platform') &&
      typeof row.machine==='string' && ids.includes(row.machine)) && row.nativeFrom==='policy');
  }
  const helper:Record<string,SyncHelper>={},selected:Record<string,HelperEntry>={};
  const used=new Set<HelpersDocument['helpers'][number]>();
  for(const id of ids){
    check(isMachineId(id) && Object.hasOwn(policy,id));
    const {platform,arch,nodePath}=policy[id];
    const matches=doc.helpers.filter(row=>(row.machine===undefined || row.machine===id) &&
      row.platform===platform && row.arch===arch && row.nodePath===nodePath);
    check(matches.length===1);used.add(matches[0]);
    helper[id]={platform,arch,nodePath,sha256:doc.js.sha256,nativeFrom:'policy'};
    selected[id]={...helper[id],...doc.js};
  }
  check(used.size===doc.helpers.length && validHelpers(helper,ids));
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
  check(Array.isArray(entries) && entries.every(row=>typeof row?.path==='string'));
  const indexes=entries.filter(row=>/(^|\/)v14-helpers\.json$/.test(row.path));
  check(indexes.length===1 && indexes[0].sha256===manifestSha && !/[\\\x00-\x1f\x7f]/.test(indexes[0].path) &&
    !indexes[0].path.split('/').some(p=>!p||p==='.'||p==='..'||p==='node_modules'));
  const bytes=read(indexes[0].path);
  check(bytes.length===indexes[0].size && hash(bytes)===manifestSha);
  const {selected}=select(bytes,value,ids);
  const js=selected[ids[0]],file=join(dirname(indexes[0].path),js.file),matches=entries.filter(e=>e.path===file);
  check(matches.length===1 && matches[0].sha256===js.sha256 && matches[0].size===js.size && js.sha256===value[ids[0]].sha256);
  const data=read(file);
  check(data.length===js.size && hash(data)===js.sha256);
  const result:Record<string,HelperEntry>={};
  for(const id of ids)result[id]={...selected[id],file};
  return result;
}
export function verifySyncHelpers(value:SyncHelpers,ids:readonly string[],manifest:Buffer,expected:string,manifestSha:string,
  read:(path:string)=>Buffer):SyncHelpers {
  verifiedHelperEntries(value,ids,manifest,expected,manifestSha,read);return value;
}
