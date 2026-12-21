import { lstatSync, opendirSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import type { Site } from './deploy-wire';
import { userDataDirectory, userDataFile } from './user-data-integrity';

const maxEntries=5_000_000, maxMs=60_000, maxDepth=128;
export class UnexplainedPrivateStore extends Error {
  constructor(){super('private-state-store-unexplained');}
}
function check(value:unknown):asserts value {if(!value)throw Error('private-state-unverified');}

/** Only this exact runtime directory has a separate discovery budget. */
export function privateStatePin(site:Site):{path:string;dev:string;ino:string}|undefined {
  const path=join(site.root,'roam','state'), st=lstatSync(path,{bigint:true,throwIfNoEntry:false});
  if(!st)return;
  check(userDataDirectory(st) && (st.mode & 0o7777n)===0o700n && realpathSync(path)===path);
  return {path,dev:String(st.dev),ino:String(st.ino)};
}

/** Never open payloads here. Return only explicit stores and their sidecars
 * to the ordinary input checks. Directory handles bound memory by depth. */
export function scanPrivateState(site:Site,registered:ReadonlySet<string>):{
  root:string;selected:Set<string>;recheck:()=>void;
} {
  const root=join(site.root,'roam','state'),pin=privateStatePin(site),selected=new Set<string>();
  const recheck=()=>{
    const now=privateStatePin(site);
    check(now?.dev===pin?.dev && now?.ino===pin?.ino);
  };
  const deadline=performance.now()+maxMs;
  let entries=0;
  const walk=(dir:string,depth:number)=>{
    check(depth<=maxDepth && performance.now()<deadline);
    const before=lstatSync(dir,{bigint:true});
    check(before.isDirectory() && realpathSync(dir)===dir);
    const handle=opendirSync(dir,{bufferSize:256});
    try {
      for(let item; (item=handle.readSync());){
        check(++entries<=maxEntries && performance.now()<deadline && !item.name.includes('\ufffd'));
        const looksLikeStore=/\.db(?:-wal|-shm|-mj.*)?$|-journal$|\.sqlite/i.test(item.name);
        if(looksLikeStore){
          const file=join(dir,item.name),base=file.replace(/-(?:wal|shm|journal|mj[^/]*)$/,'');
          if(!item.isFile() || !(registered.has(file) || base!==file && registered.has(base) && lstatSync(base,{throwIfNoEntry:false})?.isFile()))
            throw new UnexplainedPrivateStore();
          selected.add(file);
        }
        if(item.isDirectory())walk(join(dir,item.name),depth+1);
      }
    } finally {handle.closeSync();}
    const after=lstatSync(dir,{bigint:true});
    check(before.dev===after.dev && before.ino===after.ino && before.ctimeNs===after.ctimeNs && before.mtimeNs===after.mtimeNs && performance.now()<deadline);
  };
  if(pin){
    walk(root,0);
    for(const file of registered)if(file.startsWith(root+sep) && lstatSync(file,{throwIfNoEntry:false}))selected.add(file);
    for(const file of selected){
      check(userDataFile(lstatSync(file)) && realpathSync(file)===file);
      for(let dir=dirname(file);dir!==root;dir=dirname(dir))check(userDataDirectory(lstatSync(dir)));
    }
  }
  recheck();
  return {root,selected,recheck};
}
