import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {readAdmission,readServicePermit,withDeployAdmission} from './deploy-admission';
import {ledgerTimer,checkCoreEpoch,readRestarterInventory,type InhibitionJournal as Ref} from './deploy-inhibit';
import {serviceMode} from './deploy-inhibit-managers';
import {observeRestarters,sources} from './deploy-ledger-managers';
import {artifactPath,canonicalJson,strictFleetJson,type Site} from './deploy-wire';
import {privateBytes,publishEvidence} from './fleet-observe';
export {recoverJournaledManager} from './deploy-manager-recovery';

type At=Ref['from'];
export type ReadyGrant={root:string;specSha256:string;install:string;revision:number;definitionSha256:string};
export type RestrictedStart={version:1;grantSha256:string;pid:number;birth:string};
function check(ok:unknown):asserts ok {if(!ok)throw Error('manager-transition');}
const bytes=(value:unknown)=>Buffer.from(canonicalJson(value));
const hash=(value:unknown)=>createHash('sha256').update(bytes(value)).digest('hex');

/** The service sorts last. Earlier switches must have settled before any service effect. */
export function managerTransition(site:Site,prior:Ref,at:At,generation:number):{
  verifyRestored(pid:number,birth:string):void;
  startRestricted(grant:ReadyGrant,start:()=>Promise<void>):Promise<RestrictedStart>;
  verifyRestricted(grant:ReadyGrant):Promise<RestrictedStart>;
  pending():boolean;inhibit():Promise<void>;resume():Promise<Ref>;checkCold():Promise<void>;restore(start:()=>Promise<void>):Promise<void>;
}{
  const source=sources(site),{manager,route}=source,{run}=at;
  check(prior.from.run===run && at.slot==='act');
  const saved=readRestarterInventory(site,prior.from,prior.artifact);
  const index=saved.entries.length-1,row=saved.entries[index];
  check(row?.kind==='service' && row.id===`z-service:${row.label}` && serviceMode(row.label) && !saved.unknown.length);
  const {original,baseline,sha}=strictFleetJson(Buffer.from(row.definition)) as {
    original:null|{pid:number;birth:string};baseline:'enabled'|'disabled';sha:string};
  check(baseline===source.serviceBaseline && row.enabled===!!original);
  const intent={version:1,run,machine:site.machine,source:at,generation,prior:prior.artifact.sha256,boot:saved.boot,
    id:row.label,baseline,pid:original?.pid??null,birth:original?.birth??null,definitionSha256:sha};
  const receipt={version:1,intentSha256:hash(intent),enabled:false,running:false};
  const journal={version:1,source:at,prior,generation};
  const from=(name:string)=>artifactPath(site,run,at.action,at.slot,name);
  const exists=(name:string)=>!!lstatSync(from(name),{throwIfNoEntry:false});
  function verify(name:string,value:unknown){check(privateBytes(from(name),1048576).equals(bytes(value)));}
  function save(name:string,value:unknown){
    if(!exists(name))publishEvidence(from(name),bytes(value));
    verify(name,value);
  }
  const pending=()=>exists('manager-intent.json');
  function authority(){
    verify('journal.json',journal);
    for(const [i,entry] of saved.entries.entries()){
      if(!entry.enabled && !(entry.kind==='timer' && entry.active))continue;
      try {
        verify(`inhibit-${i}.json`,{version:1,run,generation,id:entry.id,definition:entry.definition});
        if(i!==index)verify(`inhibited-${i}.json`,{version:1,run,generation,id:entry.id});
      }catch(error){
        if(ledgerTimer(entry))throw Error(`timer-drift:${entry.label}`);
        throw error;
      }
    }
  }
  async function fence(mode:'closed'|'services'){
    const a=await readAdmission(site.root);
    check(a.state==='valid' && a.mode===mode && a.run===run && a.generation===generation);
    if(mode==='services'){
      const permit=readServicePermit(site.root,row.label);
      const service=(await source.observe(site,run)).service;
      check((service.priorDefinition??service.definition)===sha);
      check(permit?.run===run && permit.generation===generation && permit.mode===serviceMode(row.label) && permit.definitionSha256===service.definition);
    }
  }
  async function observe(restoring=false){
    const {job,inventory,frame}=await observeRestarters(site,run,route,manager,undefined,restoring?'restore':'pause');
    checkCoreEpoch(saved.core,inventory.core);
    check(job.id===row.label && (frame.service.priorDefinition??job.sha)===sha && !job.masked && frame.boot===saved.boot);
    const expected={...saved,entries:saved.entries.map(e=>({...e,active:e.kind==='timer'?false:e.active,enabled:e===row && job.active,recovery:e===row && job.active}))};
    const actual={...inventory,entries:[...inventory.entries].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)};
    for(const [i,entry] of expected.entries.entries()){
      if(ledgerTimer(entry) && (!actual.entries[i] || canonicalJson(entry)!==canonicalJson(actual.entries[i])))
        throw Error(`timer-drift:${entry.label}`);
    }
    check(canonicalJson(expected)===canonicalJson(actual));
    return {...job,birth:frame.service.birth};
  }
  async function effect(verb:'disable'|'stop'|'enable'){
    await fence(verb==='enable'?'services':'closed');
    const command=manager.platform==='darwin'?['/bin/launchctl',verb==='stop'?'bootout':verb,`gui/${manager.uid}/${row.label}`]:
      ['/usr/bin/systemctl','--user',verb,row.label];
    const result=await manager.run(command);
    check(result.code===0 && !result.stderr.length);
  }
  async function cold(){
    const job=await observe();
    check(job.enabled==='disabled' && !job.active && job.pid===null && (manager.platform!=='darwin' || !job.loaded));
    await source.verifyStopped();
  }
  function proof(){
    authority();
    if(!original){check(!pending() && baseline==='disabled');return;}
    verify('manager-intent.json',intent);verify('manager-receipt.json',receipt);
  }
  // Called with the admission lock held, including on recovery.
  async function inhibit(){
    check(original);authority();check(!exists('manager-enable.json') && !exists('manager-restored.json'));await fence('closed');
    const before=await observe();
    if(!pending()){
      check(before.active && before.enabled===baseline && !exists('manager-receipt.json'));
      save('manager-intent.json',intent);
    }
    verify('manager-intent.json',intent);
    if(!exists('manager-receipt.json')){
      let job=await observe();
      if(job.enabled==='enabled'){
        check(baseline==='enabled' && job.active && !exists('manager-stop.json'));
        await effect('disable');job=await observe();
      }
      check(job.enabled==='disabled');
      if(job.active){
        check(!exists('manager-stop.json'));
        save('manager-stop.json',intent);
        const fresh=await observe();check(fresh.active && fresh.enabled==='disabled');
        await effect('stop');
      }
    }
    await cold();await fence('closed');
    save('manager-receipt.json',receipt);
  }
  function restored(pid:number,birth:string,mode:'recovery'|'restricted'){
    if(mode==='recovery' && !exists('manager-receipt.json')){
      authority();verify('manager-intent.json',intent);
      if(exists('manager-stop.json'))verify('manager-stop.json',intent);
      check(original && pid===original.pid && birth===original.birth);
    }else {proof();check(original && pid!==original.pid && birth!==original.birth);}
    verify('manager-enable.json',intent);
    verify('manager-enabled.json',{version:1,intentSha256:hash(intent),enabled:baseline==='enabled'});
    verify('manager-restored.json',{version:1,intentSha256:hash(intent),pid,birth});
  }
  async function restore(start:()=>Promise<void>,mode:'recovery'|'restricted'){
    check(original);
    let partial=false;
    await withDeployAdmission(site.root,async()=>{
      await fence('services');
      if(mode==='recovery' && !exists('manager-receipt.json')){
        authority();verify('manager-intent.json',intent);
        if(exists('manager-stop.json'))verify('manager-stop.json',intent);
        const job=await observe(true);
        check(job.active && job.pid===original.pid && job.birth===original.birth &&
          (job.enabled==='disabled' || job.enabled===baseline));
        save('manager-enable.json',intent);
        if(baseline==='enabled' && job.enabled==='disabled'){
          check(!exists('manager-enabled.json'));await effect('enable');
        }
        const after=await observe(true);
        check(after.active && after.pid===original.pid && after.birth===original.birth && after.enabled===baseline);
        await fence('services');
        save('manager-enabled.json',{version:1,intentSha256:hash(intent),enabled:baseline==='enabled'});
        save('manager-restored.json',{version:1,intentSha256:hash(intent),pid:original.pid,birth:original.birth});
        partial=true;return;
      }
      proof();
      const job=await observe(true);
      if(!exists('manager-enable.json')){
        check(!job.active && job.enabled==='disabled');await source.verifyStopped();
        save('manager-enable.json',intent);
      }
      verify('manager-enable.json',intent);
      if(baseline==='enabled' && job.enabled==='disabled'){
        check(!job.active && !exists('manager-enabled.json'));
        await effect('enable');
      }
      check((await observe(true)).enabled===baseline);await fence('services');
      save('manager-enabled.json',{version:1,intentSha256:hash(intent),enabled:baseline==='enabled'});
    });
    if(partial)return;
    // A21 takes the admission lock itself and checks the service grant before starting.
    if(!(await observe(true)).active){
      check(!exists('manager-restored.json'));await fence('services');await start();
    }
    const after=await observe(true);
    check(after.active && after.enabled===baseline && after.pid!==original.pid && after.birth && after.birth!==original.birth);
    await fence('services');
    save('manager-restored.json',{version:1,intentSha256:hash(intent),pid:after.pid,birth:after.birth});
  }
  const started='restricted-starting.json',completed='restricted-service.json';
  function binding(grant:ReadyGrant){
    return {version:1,grant,intentSha256:hash(intent)};
  }
  async function restricted(grant:ReadyGrant,record:boolean):Promise<RestrictedStart>{
    const claim=binding(grant);
    if(!exists(started) || !exists('manager-restored.json') || !record && !exists(completed))throw Error('restricted-service-unsettled');
    if(!privateBytes(from(started),4096).equals(bytes(claim)))throw Error('restricted-service-conflict');
    await fence('services');
    const job=await observe(true);
    if(!job.active || !job.pid || !job.birth)throw Error('restricted-service-exited');
    if(job.enabled!==baseline || job.sha!==grant.definitionSha256)throw Error('restricted-service-conflict');
    if(!privateBytes(from('manager-restored.json'),4096).equals(bytes({version:1,intentSha256:hash(intent),pid:job.pid,birth:job.birth})))
      throw Error('restricted-service-replaced');
    restored(job.pid,job.birth,'restricted');
    const receipt:RestrictedStart={version:1,grantSha256:hash(claim),pid:job.pid,birth:job.birth};
    await fence('services');
    if(record && !exists(completed))publishEvidence(from(completed),bytes(receipt));
    if(!privateBytes(from(completed),4096).equals(bytes(receipt)))throw Error('restricted-service-conflict');
    return receipt;
  }
  return {pending,inhibit,restore:start=>restore(start,'recovery'),verifyRestored:(pid,birth)=>restored(pid,birth,'recovery'),
    async startRestricted(grant,start){
      if(!exists(started)){
        proof();await fence('services');
        const before=await observe(true);
        if(!original || before.active || before.sha!==grant.definitionSha256 || exists('manager-enable.json') ||
          exists('manager-restored.json') || exists(completed))throw Error('restricted-service-conflict');
        // Persist before enabling the unit: an enable can itself start it.
        // No replay is allowed to issue a second start after this boundary.
        publishEvidence(from(started),bytes(binding(grant)));
        await restore(start,'restricted');
      }
      return restricted(grant,true);
    },
    verifyRestricted:grant=>restricted(grant,false),
    async resume(){
      return withDeployAdmission(site.root,async()=>{
        check(pending());await inhibit();
        save(`inhibited-${index}.json`,{version:1,run,generation,id:row.id});
        save('inhibit.json',{version:1,run,generation,prior:prior.artifact.sha256});
        return {from:at,artifact:{name:'journal.json',sha256:hash(journal),bytes:bytes(journal).length}};
      });
    },
    async checkCold(){proof();await cold();await fence('closed');},
  };
}
