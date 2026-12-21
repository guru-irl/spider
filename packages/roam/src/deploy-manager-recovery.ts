import {timerHold} from './deploy-restarter-check';
import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {link,unlink} from 'node:fs/promises';
import {writePrivateJson} from '@spider/herdr/sessions/registry';
import {readAdmission,readServicePermit,withDeployAdmission} from './deploy-admission';
import {ledgerTimer,readRestarterInventory,type InhibitionJournal as Ref} from './deploy-inhibit';
import {managers,serviceMode} from './deploy-inhibit-managers';
import {sources} from './deploy-ledger-managers';
import {artifactPath,canonicalJson,strictFleetJson,type Artifact,type Site} from './deploy-wire';
import {privateBytes} from './fleet-observe';

type At=Ref['from'];
export type RecoveryAnchor={head:string;revision:number;logSha256:string;preparedSha256:string};
type RecoveryPorts={
  anchor:RecoveryAnchor;
  verifyAnchor(anchor:RecoveryAnchor):Promise<void>;
  /** Recheck the retained journal head and reject the apply latch. */
  authorize():Promise<void>;
  /** Journal and establish the services admission and exact service permit. */
  prepare():Promise<void>;
  /** Start under the admission lock, rechecking authority immediately before the effect. */
  start():Promise<void>;
  birth(pid:number):Promise<string|null>;
  verifyActive(pid:number,birth:string):Promise<void>;
};
const encode=(value:unknown)=>Buffer.from(canonicalJson(value));
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function check(value:unknown):asserts value {if(!value)throw Error('manager-recovery-unproven');}
const digest=(value:unknown):value is string=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);

/**
 * Reconcile a journaled manager intent without relaxing the normal stop/restore
 * helper. The begin and receipt records link to the original intent by hash.
 */
export async function recoverJournaledManager(site:Site,prior:Ref,at:At,generation:number,io:RecoveryPorts):Promise<Artifact|null> {
  const file=(name:string)=>artifactPath(site,at.run,at.action,at.slot,name);
  const exists=(name:string)=>!!lstatSync(file(name),{throwIfNoEntry:false});
  if(!exists('manager-intent.json'))return null;
  const authorize=async()=>{await io.authorize();};
  try {
    await authorize();
    check(at.slot==='act' && prior.from.run===at.run && Number.isSafeInteger(generation) && generation>=0 &&
      io && [io.authorize,io.verifyAnchor,io.prepare,io.start,io.birth,io.verifyActive].every(fn=>typeof fn==='function'));
    const source=sources(site),manager=source.manager,saved=readRestarterInventory(site,prior.from,prior.artifact);
    const index=saved.entries.length-1,row=saved.entries[index],mode=row && serviceMode(row.label);
    check(row?.kind==='service' && row.id===`z-service:${row.label}` && mode && !saved.unknown.length);
    const definition=strictFleetJson(Buffer.from(row.definition)) as {baseline:unknown;original:unknown;sha:unknown;path:unknown};
    const original=definition.original as {pid:number;birth:string}|null;
    check((definition.baseline==='enabled' || definition.baseline==='disabled') && definition.baseline===source.serviceBaseline &&
      digest(definition.sha) && typeof definition.path==='string' && (original===null || Number.isSafeInteger(original?.pid) && original.pid>0 &&
        typeof original.birth==='string' && original.birth.length>0) && row.enabled===!!original);
    const baseline=definition.baseline,sha=definition.sha;
    const intent={version:1,run:at.run,machine:site.machine,source:at,generation,prior:prior.artifact.sha256,boot:saved.boot,
      id:row.label,baseline,pid:original?.pid??null,birth:original?.birth??null,definitionSha256:sha};
    const verify=(name:string,value:unknown)=>check(privateBytes(file(name),1048576).equals(encode(value)));
    const intentBytes=privateBytes(file('manager-intent.json'),1048576);
    check(intentBytes.equals(encode(intent)));
    verify('journal.json',{version:1,source:at,prior,generation});
    const journalBytes=privateBytes(file('journal.json'),1048576);
    for(const [i,entry] of saved.entries.entries()){
      if(!entry.enabled && !(entry.kind==='timer' && entry.active))continue;
      verify(`inhibit-${i}.json`,{version:1,run:at.run,generation,id:entry.id,definition:entry.definition});
      if(i!==index)verify(`inhibited-${i}.json`,{version:1,run:at.run,generation,id:entry.id});
    }
    if(exists('manager-stop.json'))verify('manager-stop.json',intent);
    const backend=managers(manager,null,site.root),spec=backend.targets[0];
    check(spec.id===row.label && manager.uid===process.getuid?.());
    async function observe(){
      // A service receipt cannot authorize a rearmed timer. Keep the
      // original dispatch guards cold until verified, normal admission.
      for(const entry of saved.entries){
        if(!ledgerTimer(entry))continue;
        const {unit,target}=await backend.timer(entry.label);
        if(unit.active || unit.enabled!=='disabled' || entry.definition!==canonicalJson({sha:unit.sha,target:target.id}) ||
            !saved.entries.some(e=>e.id===`target:${target.id}` && e.definition===target.sha))throw Error(`timer-drift:${entry.label}`);
      }
      const job=await backend.read(spec,undefined,true);
      check(job.id===row.label && job.sha===sha && job.path===definition.path && !job.masked &&
        (manager.platform==='darwin' || job.loaded));
      let enabled=job.enabled;
      if(manager.platform==='darwin'){
        const result=await manager.run(['/bin/launchctl','print-disabled',`gui/${manager.uid}`]);
        check(result.code===0 && !result.stderr.length && result.stdout.length<=512*1024);
        const lines=new TextDecoder('utf8',{fatal:true}).decode(result.stdout).split('\n').map(line=>line.trim()).filter(Boolean);
        check(lines.shift()==='disabled services = {' && lines.pop()==='}');
        const entries=lines.filter(line=>line.startsWith(`"${row.label}"`));
        check(entries.length<=1);
        const match=entries.length?/^"([A-Za-z0-9][A-Za-z0-9_.@:-]{0,254})"\s*=>\s*(enabled|disabled)$/.exec(entries[0]):null;
        check(!entries.length || match && match[1]===row.label);
        enabled=match?.[2]??'enabled';
      }
      check(enabled==='enabled' || enabled==='disabled');
      const birth=job.pid===null?null:await io.birth(job.pid);
      check(job.active ? job.pid!==null && !!birth : job.pid===null && birth===null);
      if(job.active && job.pid && birth)await io.verifyActive(job.pid,birth);
      return {enabled:enabled==='enabled',active:job.active,pid:job.pid,birth};
    }
    const matches=(state:Awaited<ReturnType<typeof observe>>)=>state.enabled===(baseline==='enabled') && state.active===!!original;
    const permit=async()=>{
      const a=await readAdmission(site.root),p=readServicePermit(site.root,row.label);
      check(a.state==='valid' && a.run===at.run && a.generation===generation && (a.mode==='services' || a.mode==='roster') &&
        p && p.run===at.run && p.generation===generation && p.label===row.label && p.mode===mode && p.definitionSha256===sha);
    };
    const oldBegin=exists('manager-recovery-begin.json') ? strictFleetJson(privateBytes(file('manager-recovery-begin.json'),1048576)) as {anchor?:RecoveryAnchor} : null;
    const anchor=oldBegin?.anchor??io.anchor;
    check(anchor && digest(anchor.head) && Number.isSafeInteger(anchor.revision) && anchor.revision>=0 && digest(anchor.logSha256) && digest(anchor.preparedSha256));
    await io.verifyAnchor(anchor);
    const begin={version:1,kind:'manager-recovery-begin',previous:hash(intentBytes),journal:hash(journalBytes),anchor,run:at.run,action:at.action,machine:site.machine,id:row.label};
    const beginBytes=encode(begin);
    async function publish(name:string,value:unknown):Promise<Artifact>{
      const bytes=encode(value);
      try {await writePrivateJson(file(name),JSON.parse(bytes.toString()),async(source,target)=>{await link(source,target);await unlink(source);});}
      catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
      check(privateBytes(file(name),1048576).equals(bytes));
      return {name,bytes:bytes.length,sha256:hash(bytes)};
    }
    let current=await observe();
    check(!(!original && current.active) && !(baseline==='disabled' && current.enabled));
    if(original && current.active && (current.pid!==original.pid || current.birth!==original.birth) && !exists('manager-restored.json'))await permit();
    if(exists('manager-restored.json')){
      const {managerTransition}=await import('./deploy-manager-transition');
      check(matches(current) && current.pid && current.birth);
      managerTransition(site,prior,at,generation).verifyRestored(current.pid,current.birth);
      return null;
    }
    if(exists('manager-recovery.json')){
      verify('manager-recovery-begin.json',begin);
      const bytes=privateBytes(file('manager-recovery.json'),1048576),receipt=strictFleetJson(bytes) as Record<string,unknown>;
      check(bytes.equals(encode(receipt)) && Object.keys(receipt).sort().join(',')==='active,birth,enabled,id,intent,kind,machine,pid,previous,run,version' &&
        receipt.version===1 && receipt.kind==='manager-recovery' && receipt.previous===hash(beginBytes) && receipt.intent===hash(intentBytes) &&
        receipt.run===at.run && receipt.machine===site.machine && receipt.id===row.label && receipt.enabled===(baseline==='enabled') &&
        receipt.active===!!original && (receipt.active ? Number.isSafeInteger(receipt.pid) && (receipt.pid as number)>0 && typeof receipt.birth==='string' && !!receipt.birth : receipt.pid===null && receipt.birth===null) && matches(current));
      await authorize();current=await observe();check(matches(current));
      return {name:'manager-recovery.json',bytes:bytes.length,sha256:hash(bytes)};
    }
    await authorize();await publish('manager-recovery-begin.json',begin);
    if(!matches(current)){
      await authorize();await io.prepare();await authorize();await permit();
      current=await observe();check(!(!original && current.active) && !(baseline==='disabled' && current.enabled));
      if(baseline==='enabled' && !current.enabled){
        await withDeployAdmission(site.root,async()=>{
          await authorize();await permit();const before=await observe();
          check(!before.enabled && before.active===current.active && before.pid===current.pid && before.birth===current.birth);
          const command=manager.platform==='darwin'?['/bin/launchctl','enable',`gui/${manager.uid}/${row.label}`]:['/usr/bin/systemctl','--user','enable',row.label];
          const result=await manager.run(command);check(result.code===0 && !result.stderr.length);
        });
        await authorize();current=await observe();check(current.enabled);
      }
      if(original && !current.active){
        await authorize();await permit();await io.start();await authorize();current=await observe();
      }
    }
    check(matches(current));await authorize();
    const again=await observe();check(matches(again) && again.pid===current.pid && again.birth===current.birth);await authorize();
    return await publish('manager-recovery.json',{version:1,kind:'manager-recovery',previous:hash(beginBytes),intent:hash(intentBytes),
      run:at.run,machine:site.machine,id:row.label,enabled:again.enabled,active:again.active,pid:again.pid,birth:again.birth});
  } catch(error) {
    if(error instanceof Error && (error.message==='manager-recovery-after-latch' || timerHold(error.message)))throw error;
    throw Error('manager-recovery-unproven');
  }
}

/** Validate a completed receipt without re-enabling or inspecting a possibly upgraded manager. */
export async function verifyCompletedManagerRecovery(site:Site,prior:Ref,at:At,generation:number,
    verifyAnchor:(anchor:RecoveryAnchor)=>Promise<void>):Promise<boolean>{
  const file=(name:string)=>artifactPath(site,at.run,at.action,at.slot,name);
  if(!lstatSync(file('manager-recovery.json'),{throwIfNoEntry:false}))return false;
  try {
    const saved=readRestarterInventory(site,prior.from,prior.artifact),source=sources(site),index=saved.entries.length-1,row=saved.entries[index];
    check(at.slot==='act' && prior.from.run===at.run && row?.kind==='service' && row.id===`z-service:${row.label}` && !saved.unknown.length);
    const def=strictFleetJson(Buffer.from(row.definition)) as {baseline:unknown;original:{pid:number;birth:string}|null;sha:unknown};
    check((def.baseline==='enabled' || def.baseline==='disabled') && def.baseline===source.serviceBaseline && digest(def.sha) &&
      (def.original===null || Number.isSafeInteger(def.original?.pid) && def.original.pid>0 && typeof def.original.birth==='string' && !!def.original.birth) && row.enabled===!!def.original);
    const intent={version:1,run:at.run,machine:site.machine,source:at,generation,prior:prior.artifact.sha256,boot:saved.boot,id:row.label,
      baseline:def.baseline,pid:def.original?.pid??null,birth:def.original?.birth??null,definitionSha256:def.sha};
    const verify=(name:string,value:unknown)=>check(privateBytes(file(name),1048576).equals(encode(value)));
    const intentBytes=privateBytes(file('manager-intent.json'),1048576),journal=privateBytes(file('journal.json'),1048576);
    check(intentBytes.equals(encode(intent)) && journal.equals(encode({version:1,source:at,prior,generation})));
    for(const [i,entry] of saved.entries.entries())if(entry.enabled || entry.kind==='timer' && entry.active){
      verify(`inhibit-${i}.json`,{version:1,run:at.run,generation,id:entry.id,definition:entry.definition});
      if(i!==index)verify(`inhibited-${i}.json`,{version:1,run:at.run,generation,id:entry.id});
    }
    if(lstatSync(file('manager-stop.json'),{throwIfNoEntry:false}))verify('manager-stop.json',intent);
    const beginBytes=privateBytes(file('manager-recovery-begin.json'),1048576),begin=strictFleetJson(beginBytes) as {anchor:RecoveryAnchor};
    const anchor=begin?.anchor;
    check(anchor && digest(anchor.head) && Number.isSafeInteger(anchor.revision) && anchor.revision>=0 && digest(anchor.logSha256) && digest(anchor.preparedSha256));
    verify('manager-recovery-begin.json',{version:1,kind:'manager-recovery-begin',previous:hash(intentBytes),journal:hash(journal),anchor,
      run:at.run,action:at.action,machine:site.machine,id:row.label});
    await verifyAnchor(anchor);
    const bytes=privateBytes(file('manager-recovery.json'),1048576),receipt=strictFleetJson(bytes) as Record<string,unknown>;
    check(bytes.equals(encode(receipt)) && Object.keys(receipt).sort().join(',')==='active,birth,enabled,id,intent,kind,machine,pid,previous,run,version' &&
      receipt.version===1 && receipt.kind==='manager-recovery' && receipt.previous===hash(beginBytes) && receipt.intent===hash(intentBytes) &&
      receipt.run===at.run && receipt.machine===site.machine && receipt.id===row.label && receipt.enabled===(def.baseline==='enabled') &&
      receipt.active===!!def.original && (receipt.active ? Number.isSafeInteger(receipt.pid) && (receipt.pid as number)>0 && typeof receipt.birth==='string' && !!receipt.birth : receipt.pid===null && receipt.birth===null));
    return true;
  } catch {throw Error('manager-recovery-unproven');}
}
