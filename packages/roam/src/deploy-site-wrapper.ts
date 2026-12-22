import {createHash,randomUUID} from 'node:crypto';
import {closeSync,constants,fchmodSync,fsyncSync,lstatSync,openSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {captureLegacyShim,inertNotice,legacyFenceOriginal,observeLegacyFence} from './deploy-legacy-shim';
import {canonicalJson,strictFleetJson,type Site,type Stage} from './deploy-wire';
import {readAdmission} from './deploy-admission';
import type {LegacyBinding} from './deploy-site-legacy-wrapper';
import {installedBytes} from './deploy-site-physical';

const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
export function approvedWrapper(stage:string,manifest:Buffer,approved:string):ReturnType<typeof captureLegacyShim>{
  if(hash(manifest)!==approved) throw Error('legacy-manifest-mismatch');
  const path='scripts/release/legacy-wrapper.mjs';
  const rows=(strictFleetJson(manifest) as {entries:{path:string;size:number;sha256:string}[]}).entries?.filter(r=>r.path===path);
  if(rows?.length!==1) throw Error('legacy-wrapper-missing');
  const file=captureLegacyShim(join(stage,path));
  if(file.sha256!==rows[0].sha256 || file.bytes.length!==rows[0].size) throw Error('legacy-wrapper-mismatch');
  return file;
}
export function approvedHelper(stage:string,manifest:Buffer,approved:string):{helper:string;helperSha256:string}{
  if(hash(manifest)!==approved) throw Error('legacy-manifest-mismatch');
  const path='dist/roam/legacy-binding.mjs',helper=join(stage,path);
  const rows=(strictFleetJson(manifest) as {entries:{path:string;size:number;sha256:string}[]}).entries.filter(r=>r.path===path);
  const bytes=installedBytes(helper,4*1024*1024);
  if(rows.length!==1 || rows[0].sha256!==hash(bytes) || rows[0].size!==bytes.length) throw Error('legacy-helper-mismatch');
  return {helper,helperSha256:rows[0].sha256};
}
export type WrapperGrant={stage:string;manifest:Buffer;manifestSha256:string;binding:LegacyBinding;
  capability:Stage['manifest'];journal:Stage['manifest'];authorize():Promise<void>};
function sync(dir:string){
  const fd=openSync(dir,constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_RDONLY);
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
export async function installGuardedWrapper(site:Site,grant:WrapperGrant,path:string,expected:string):Promise<{wrapper:string;binding:string;run:string;generation:number}>{
  const {binding,journal}=grant,dir=dirname(path),sidecar=`${path}.binding.json`,temp=join(dir,`.guard-${randomUUID()}`);
  const wrapper=approvedWrapper(grant.stage,grant.manifest,grant.manifestSha256);
  const helper=approvedHelper(grant.stage,grant.manifest,grant.manifestSha256);
  if(helper.helper!==binding.helper || helper.helperSha256!==binding.helperSha256 || wrapper.sha256!==expected || expected!==binding.wrapper ||
    binding.root!==site.root || binding.run!==journal.from.run || expected===hash(inertNotice(binding.run)) ||
    legacyFenceOriginal(site,journal.from,journal.artifact).path!==path) throw Error('legacy-wrapper-mismatch');
  async function authority(){
    await grant.authorize();
    const a=await readAdmission(site.root);
    if(a.state!=='valid' || a.run!==binding.run || a.generation!==binding.generation || a.mode!=='closed') throw Error('legacy-fence-mismatch');
  }
  async function guard(){
    await authority();
    if(observeLegacyFence(site,journal.from,journal.artifact)!=='after') throw Error('legacy-fence-mismatch');
  }
  await authority();
  const bytes=Buffer.from(canonicalJson(binding));
  // Extensions directories can be public-readable. The binding itself must
  // remain private and attached to the checked directory throughout readback.
  const parent=lstatSync(dir);
  function matchesBinding(){
    const before=lstatSync(sidecar,{bigint:true}), actual=installedBytes(sidecar,4*1024*1024);
    const after=lstatSync(sidecar,{bigint:true}), current=lstatSync(dir);
    return parent.isDirectory() && parent.uid===process.getuid?.() && !(parent.mode&0o022) &&
      current.dev===parent.dev && current.ino===parent.ino && current.mode===parent.mode && current.uid===parent.uid &&
      before.uid===BigInt(process.getuid!()) && (before.mode&0o7777n)===0o600n && before.nlink===1n &&
      after.dev===before.dev && after.ino===before.ino && after.ctimeNs===before.ctimeNs && actual.equals(bytes);
  }
  const result=()=>({wrapper:expected,binding:hash(bytes),run:binding.run,generation:binding.generation});
  const state=observeLegacyFence(site,journal.from,journal.artifact);
  if(state!=='after'){
    const installed=captureLegacyShim(path);
    if(state!=='unknown' || !lstatSync(sidecar,{throwIfNoEntry:false}) || !matchesBinding() || installed.sha256!==expected || installed.mode!==0o600)
      throw Error('legacy-fence-mismatch');
    await authority();
    const checked=captureLegacyShim(path);
    if(legacyFenceOriginal(site,journal.from,journal.artifact).path!==path || observeLegacyFence(site,journal.from,journal.artifact)!=='unknown' ||
      !matchesBinding() || checked.sha256!==expected || checked.mode!==0o600 || checked.dev!==installed.dev || checked.ino!==installed.ino)
      throw Error('legacy-wrapper-readback');
    return result();
  }
  try { writeFileSync(sidecar,bytes,{flag:'wx',mode:0o600,flush:true}); }
  catch(error) { if((error as NodeJS.ErrnoException).code!=='EEXIST') throw error; }
  if(!matchesBinding()) throw Error('legacy-wrapper-mismatch');
  let created=false;
  try {
    const fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);created=true;
    try {fchmodSync(fd,0o600);writeFileSync(fd,wrapper.bytes);fsyncSync(fd);} finally {closeSync(fd);}
    sync(dir);
    await guard();
    if(!matchesBinding() || captureLegacyShim(temp).sha256!==expected) throw Error('legacy-wrapper-mismatch');
    renameSync(temp,path);created=false;
    sync(dir);
    const installed=captureLegacyShim(path);
    if(installed.sha256!==expected || !matchesBinding()) throw Error('legacy-wrapper-readback');
    return result();
  } finally { if(created){unlinkSync(temp);sync(dir);} }
}
