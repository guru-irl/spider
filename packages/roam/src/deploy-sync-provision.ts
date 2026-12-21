import {lstatSync,realpathSync} from 'node:fs';
import {basename,join} from 'node:path';
import {strictFleetJson} from './deploy-wire';
import {verifiedHelperEntries,type SyncHelpers} from './deploy-sync-helpers';
import {installedBytes,sha} from './deploy-site-physical';
import {privateBytes,privateDirectory,publishEvidence} from './fleet-observe';

/** Restore package resolution only inside this run. The staged archive never carries node_modules paths. */
export function provisionSyncHelper(runDirectory:string,stage:string,machine:string,cohort:readonly string[],helpers:SyncHelpers,
  manifest:Buffer,manifestSha256:string,helperManifestSha256:string):string {
  const pin=verifiedHelperEntries(helpers,cohort,manifest,manifestSha256,helperManifestSha256,file=>installedBytes(join(stage,file),1048576))[machine];
  if(!pin || pin.platform!==process.platform || pin.arch!==process.arch || pin.nodePath!==realpathSync(process.execPath) || pin.nodeSha256!==sha(installedBytes(pin.nodePath,512*1024*1024)))throw Error('sync-helper-node');
  const path=pin.file,prefix=`${path}.closure/`;
  const {entries}=strictFleetJson(manifest) as {entries:{path:string;size:number;sha256:string}[]};
  const selected=entries.filter(row=>row.path.startsWith(prefix));
  if(!selected.some(row=>row.path===`${prefix}core.mjs`) || selected.length>20000)throw Error('sync-helper-closure');
  const root=join(runDirectory,`sync-${pin.sha256}`),name=basename(path);
  const files=new Map<string,Buffer>();
  let total=0;
  for(const row of [...selected,...entries.filter(row=>row.path===path)]){
    const segments=row.path.split('/');
    if(segments.some(part=>!part || part==='.' || part==='..' || part==='node_modules' || /[\x00-\x1f\x7f\\]/.test(part)))throw Error('sync-helper-path');
    const file=segments.slice(path.split('/').length-1).map(part=>part==='_native_modules'?'node_modules':part).join('/');
    const bytes=installedBytes(join(stage,row.path),64*1024*1024);
    total+=bytes.length;
    if(files.has(file) || total>256*1024*1024 || bytes.length!==row.size || sha(bytes)!==row.sha256)throw Error('sync-helper-drift');
    files.set(file,bytes);
  }
  privateDirectory(root);
  for(const [file,bytes] of files){
    let dir=root;
    for(const part of file.split('/').slice(0,-1)){
      dir=join(dir,part);privateDirectory(dir);
    }
    const dest=join(root,file);
    if(!lstatSync(dest,{throwIfNoEntry:false}))publishEvidence(dest,bytes);
    if(!privateBytes(dest,bytes.length).equals(bytes))throw Error('sync-helper-conflict');
  }
  return join(root,name);
}
