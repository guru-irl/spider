import {createHash} from 'node:crypto';
import {closeSync,constants,fsyncSync,lstatSync,openSync,readlinkSync,realpathSync,renameSync,symlinkSync,unlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {canonicalJson} from './deploy-wire';
import type {RetainedSite} from './deploy-site-record';
import type {LegacyMacTree} from './deploy-mac';
import type {Replacement} from './deploy-box';

export type MacIdentity={dev:string;ino:string};
export function legacyMacRoot():string {return join(homedir(),'.local/share/spider');}
export function legacyMacDestination(archive:string):string {
  if(!/^[a-f0-9]{64}$/.test(archive))throw Error('install-input-invalid');
  return join(dirname(legacyMacRoot()),`.spider-${archive}`);
}
function check(ok:unknown):asserts ok {if(!ok)throw Error('mac-pointer-conflict');}
const stat=(path:string)=>lstatSync(path,{bigint:true,throwIfNoEntry:false});
function ownedLink(path:string,target:string):boolean {
  const st=stat(path);
  return !!st?.isSymbolicLink() && st.nlink===1n && st.uid===BigInt(process.getuid!()) && readlinkSync(path)===target;
}

/** The record authenticates a physical release; launchers keep the stable spelling. */
export function macLaunchRoot(pkg:string):string {
  return /^\.spider-[a-f0-9]{64}$/.test(basename(pkg)) && dirname(pkg)===dirname(legacyMacRoot()) ? legacyMacRoot():pkg;
}
export function verifyMacLink(pkg:string,archive:string):void {
  if(macLaunchRoot(pkg)===pkg)return;
  check(pkg===legacyMacDestination(archive) && ownedLink(legacyMacRoot(),pkg) && realpathSync(legacyMacRoot())===pkg);
}

function checkedTree(tree:LegacyMacTree,expected:string):MacIdentity {
  check(tree?.version===14 && tree.packageDir===legacyMacRoot() && tree.identity &&
    /^\d+$/.test(tree.identity.dev) && /^\d+$/.test(tree.identity.ino) &&
    createHash('sha256').update(canonicalJson(tree)).digest('hex')===expected);
  return tree.identity;
}

/** No lookup descends into the checkout. Its identity is pinned by prior-tree.json. */
function paths(archive:string,identity:MacIdentity){
  const root=legacyMacRoot(),parent=dirname(root),next=legacyMacDestination(archive),backup=`${root}.legacy-${archive.slice(0,12)}`;
  function state(){
    const at=stat(root),saved=stat(backup);
    const matches=(s:typeof at)=>s?.isDirectory() && s.uid===BigInt(process.getuid!()) && !(s.mode&0o022n) &&
      String(s.dev)===identity.dev && String(s.ino)===identity.ino;
    if(matches(at) && !saved)return 'original';
    check(matches(saved));
    if(!at)return 'moved';
    check(ownedLink(root,next));return 'linked';
  }
  return {root,parent,next,backup,state};
}
function durable(parent:string,change:()=>void){
  const fd=openSync(parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{change();fsyncSync(fd);}finally{closeSync(fd);}
}
function safeParent(parent:string){
  check(realpathSync(parent)===parent);
  for(let dir=parent;;dir=dirname(dir)){
    const st=stat(dir);
    check(st?.isDirectory() && !(st.mode&0o022n) && (st.uid===BigInt(process.getuid!()) || dir!==parent && st.uid===0n));
    if(dir===dirname(dir))break;
  }
}

/** The two rows are persisted in replacement.json before either namespace change. */
export function macPointer(archive:string,prior:{tree:LegacyMacTree;hash:string}|{release:string}):{
  plan:Replacement[];read(name:string):string|null;commit(name:string):void;
}{
  const root=legacyMacRoot(),parent=dirname(root),next=legacyMacDestination(archive),temp=join(parent,`.spider-link-${archive}`);
  safeParent(parent);
  const identity='tree' in prior?checkedTree(prior.tree,prior.hash):undefined;
  const first=identity && paths(archive,identity);
  const old='release' in prior?legacyMacDestination(prior.release):null;
  const moved=first?canonicalJson({path:first.backup,identity}):null;
  const plan:Replacement[]=[];
  if(first)plan.push({name:'move-legacy',before:null,after:moved,publication:true});
  plan.push({name:'stable-link',before:old,after:next,publication:true});
  function read(name:string){
    if(first){
      const state=first.state();
      if(name==='move-legacy')return state==='original'?null:moved;
      check(name==='stable-link');return state==='linked'?next:null;
    }
    check(name==='stable-link' && old);
    if(ownedLink(root,old))return old;
    check(ownedLink(root,next));return next;
  }
  function commit(name:string){
    safeParent(parent);
    const row=plan.find(r=>r.name===name);
    check(row && read(name)===row.before && stat(next)?.isDirectory() && realpathSync(next)===next);
    if(first && name==='move-legacy'){
      durable(parent,()=>{check(first.state()==='original');renameSync(root,first.backup);});
    }else{
      // A crash between symlink and rename leaves a recognizable temporary link.
      if(!stat(temp))symlinkSync(next,temp);
      durable(parent,()=>{
        check(ownedLink(temp,next) && (first?first.state()==='moved':read(name)===old));
        renameSync(temp,root);
      });
    }
    check(read(name)===row.after);
  }
  return {plan,read,commit};
}

/** Only a separately authorized, unlatched restore may run this. Never install cleanup. */
export async function restoreMacPointer(record:RetainedSite,tree:LegacyMacTree):Promise<void>{
  const {site,run}=record,head=await record.current();
  if(head.firstApply!==null || head.applyIntent || head.progress.converted || head.progress.ready ||
    head.children.some(c=>c.verb==='db:apply') || head.targets.some(t=>t.history.some(e=>e.intent.step==='install')))
    throw Error('mac-publication-forward-only');
  check(site.role==='hub' && head.spec.hub===site.machine && head.spec.run===run && head.revision===record.state.revision &&
    head.roots.some(r=>r.intent.step==='restore' && r.intent.target===site.machine && !r.result));
  const {root,parent,backup,state}=paths(head.spec.archiveSha256,checkedTree(tree,head.spec.cut.old[site.machine]));
  safeParent(parent);
  if(state()==='linked')durable(parent,()=>{check(state()==='linked');unlinkSync(root);});
  if(state()==='moved')durable(parent,()=>{check(state()==='moved');renameSync(backup,root);});
  check(state()==='original');
}
