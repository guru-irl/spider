import { lstatSync, opendirSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import type { Site } from './deploy-wire';
import { userDataDirectory, userDataFile } from './user-data-integrity';

const maxEntries=5_000_000, maxMs=60_000, maxDepth=128;
export class UnexplainedPrivateStore extends Error {
  constructor(kind:'store'|'transcript'='store'){super(`private-state-${kind}-unexplained`);}
}
function check(value:unknown):asserts value {if(!value)throw Error('private-state-unverified');}

/** Only this exact runtime directory has a separate discovery budget. */
export function privateStatePin(site:Site):{path:string;dev:string;ino:string}|undefined {
  const path=join(site.root,'roam','state'), st=lstatSync(path,{bigint:true,throwIfNoEntry:false});
  if(!st)return;
  check(userDataDirectory(st) && (st.mode & 0o7777n)===0o700n && realpathSync(path)===path);
  return {path,dev:String(st.dev),ino:String(st.ino)};
}

/** Name-only for unselected runtime data: opening millions of payloads
 * exceeds the walk budget and closing SQLite descriptors can drop locks.
 * Selected inputs still go through ordinary inventory and header checks. */
export function scanPrivateState(site:Site,registered:ReadonlySet<string>):{
  root:string;selected:Set<string>;recheck:()=>void;checkTranscripts:(roots:ReadonlySet<string>)=>void;
} {
  const root=join(site.root,'roam','state'),pin=privateStatePin(site),selected=new Set<string>();
  const recheck=()=>{
    const now=privateStatePin(site);
    check(now?.dev===pin?.dev && now?.ino===pin?.ino);
  };
  // A child_transcript event can select a root only after its store is read.
  // Hold the directory names, not all of their entries, until then.
  const sessions=new Set<string>(),children=new Set<string>();
  const checkTranscripts=(roots:ReadonlySet<string>)=>{
    for(const dir of children)if(!roots.has(dir))throw new UnexplainedPrivateStore('transcript');
    for(const dir of sessions){
      let parent=dir;
      while(parent!==root && !roots.has(parent))parent=dirname(parent);
      if(parent===root)throw new UnexplainedPrivateStore('transcript');
    }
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
        if(item.name.endsWith('.jsonl')){
          if(!item.isFile())throw new UnexplainedPrivateStore('transcript');
          sessions.add(dir);
        }
        if(item.name==='subagent-sessions' && item.isDirectory())children.add(dir);
        check(sessions.size+children.size<=100_000);
        const looksLikeStore=/\.db3?(?:-wal|-shm|-mj.*)?$|-journal$|\.sqlite/i.test(item.name);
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
  return {root,selected,recheck,checkTranscripts};
}
