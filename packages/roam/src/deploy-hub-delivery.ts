import {randomUUID} from 'node:crypto';
import {lstatSync} from 'node:fs';
import type {ScopeDocument} from './deploy-cut-approval';
import {retainedEvidence} from './deploy-hub-evidence';
import {publish,readCold} from './deploy-hub-bindings';
import {digest,encode,requireHub,same,type HubChannel,type Machine} from './deploy-hub-channel';
import type {DeliveryContext,DeliveryPorts,Driver,SyncRow,SyncStatus} from './deploy-ledger-delivery';
import {syncBackup,syncClaim} from './deploy-sync-process';
import {artifactPath,parseReceipt,strictFleetJson,type Site} from './deploy-wire';
import type {MigrationSpec,MigrationState,Pin} from './fleet-migration';
import {privateBytes,publishEvidence} from './fleet-observe';

type Readback={run:string;machine:Machine;source:Pin;readiness:{helper:string;keys:string[];pending:DeliveryContext['pending']}};
function prepare(state:MigrationState){
  const roots=state.roots.filter(r=>r.intent.step==='prepare' && !r.result);
  requireHub(state.outcome==='active' && roots.length===1 && !state.events.some(e=>e.kind==='revoke-permits'),'sync-head');
  return roots[0].intent.action;
}
function result(state:MigrationState,target:Machine,verb:'db:inventory'|'db:backup-a'|'pin:backup-a'|'db:sync',parent=prepare(state)){
  const matches=state.children.filter(c=>c.parent===parent && c.target===target && c.step==='prepare' && c.verb===verb && c.sample===0);
  const child=matches[0],value=child?.result;
  requireHub(matches.length===1 && value?.outcome==='success' && value.pin.machine===target && value.pin.ref.from.run===state.spec.run &&
    value.pin.ref.from.action===child.action && value.pin.ref.from.slot==='act','sync-origin');
  return value.pin;
}

/** Reopen the sealed A set, including each independent site observation. The
 * shared store keys are fixed before sync and compared with both later passes. */
async function context(fresh:(pin:Pin)=>Buffer|Promise<Buffer>,state:MigrationState,cohort:ScopeDocument['cohort']):Promise<DeliveryContext>{
  const {spec}=state,{hub,run,cut,machines}=spec,parent=prepare(state),source=result(state,hub,'pin:backup-a');
  requireHub(machines.length===8 && cohort.length===machines.length && machines.every(m=>cohort.some(row=>row.id===m)),'sync-cohort');
  const backups=machines.map(m=>result(state,m,'db:backup-a'));
  requireHub(source.ref.artifact.name==='backup-index.json' && (await fresh(source)).equals(encode({version:1,generation:'A',run,parent,backups})),'sync-index');
  const observed=state.producers.filter(p=>p.machine===hub && p.ref.from.action===source.ref.from.action && p.ref.artifact.name==='backup-reads.json');
  requireHub(observed.length===1,'sync-readback');
  const bytes=await fresh(observed[0]);
  syncBackup(state,parent,source.ref,()=>bytes);
  const {readings,verified}=strictFleetJson(bytes) as {readings:Pin[];verified:Pin[]};
  requireHub(verified?.length===machines.length,'sync-readback');
  const pending={map:0,launch:0,operation:0,move:0};
  const sites=await Promise.all(machines.map(async(machine,i)=>{
    const backup=backups[i],inventory=result(state,machine,'db:inventory'),backupObservation=verified[i];
    const pin=readings.find(p=>p.machine===machine)!;
    const sample=strictFleetJson(await fresh(pin)) as Readback;
    requireHub(sample.run===run && sample.machine===machine && same(sample.source,backup) && backupObservation.machine===hub &&
      backupObservation.ref.from.action===backup.ref.from.action && backupObservation.ref.from.slot===observed[0].ref.from.slot &&
      backupObservation.ref.artifact.name==='backup-verified.json' &&
      (await fresh(backupObservation)).equals(encode({version:1,machine,backup:backup.ref,verified:true})),'sync-source');
    const {keys,helper,pending:counts}=sample.readiness;
    requireHub(helper===cut.helper[machine].sha256 && Array.isArray(keys) && keys.includes('global') &&
      keys.every(key=>typeof key==='string') && new Set(keys).size===keys.length,'sync-helper');
    for(const key of Object.keys(pending) as (keyof typeof pending)[]){
      requireHub(Number.isSafeInteger(counts[key]) && counts[key]>=0,'sync-count');pending[key]+=counts[key];
    }
    const manifest=strictFleetJson(await fresh(backup)) as {generation:string;machine:string;inventory:string};
    const {digest:inventoryDigest}=strictFleetJson(await fresh(inventory)) as {digest:string};
    requireHub(manifest.generation==='A' && manifest.machine===machine && manifest.inventory===inventoryDigest &&
      inventory.ref.artifact.name==='inventory.json' && /^[a-f0-9]{64}$/.test(inventoryDigest),'sync-inventory');
    return {machine,core:cohort.find(c=>c.id===machine)!.core,old:cut.old[machine],inventory,inventoryDigest,
      backup,backupObservation,ageLimitMs:120000,common:keys};
  }));
  requireHub(Object.values(pending).every(n=>n===0),'sync-pending');
  const keys=new Set(sites.find(s=>s.machine===hub)!.common);
  for(const row of sites)row.common=row.common.filter(k=>keys.has(k));
  const configured=sites.filter(s=>s.machine!==hub).map(({machine,core})=>({machine,core}));
  return {hub,scope:cut.scope,backupA:source.ref,sites,configured,pending,
    grant:{helper:cut.helper[hub].sha256,peers:configured.map(p=>p.machine),exclusive:true}};
}

/** The hub already retained the pinned A observations. Reopen them here so
 * neither the refresh request nor the sync cache can choose the shared keys. */
export async function statusPeers(site:Site,state:MigrationState,cohort:ScopeDocument['cohort']):Promise<DeliveryContext['sites']>{
  requireHub(site.role==='hub' && site.machine===state.spec.hub,'sync-hub');
  const {sites,hub}=await context(retainedEvidence(state.spec,site).read,state,cohort);
  return sites.filter(s=>s.machine!==hub);
}

/** The pinned helper writes sync-result only after drain and close. The job
 * publishes sync.json only after the synchronous helper process has exited. */
function settled(site:Site,state:MigrationState,parent=prepare(state)){
  const {spec}=state,{run,hub}=spec,publication=result(state,hub,'pin:backup-a',parent);
  const sync=result(state,hub,'db:sync',parent),action=sync.ref.from.action,child=state.children.find(c=>c.action===action)!;
  const claim=syncClaim(site,state,parent,action,publication.ref);
  requireHub(privateBytes(claim.file,8192).equals(claim.bytes),'sync-claim');
  const file=(name:string)=>artifactPath(site,run,action,'act',name);
  const owner=strictFleetJson(privateBytes(file('started.json'),4096)) as {pid:number;birth:string};
  requireHub(Number.isSafeInteger(owner.pid) && owner.pid>0 && typeof owner.birth==='string' && owner.birth,'sync-owner');
  let gone=false;
  try{process.kill(owner.pid,0);}catch(error){gone=(error as NodeJS.ErrnoException).code==='ESRCH';}
  requireHub(gone,'sync-alive');
  const receipt=privateBytes(file('receipt.json'),65536),r=parseReceipt(receipt);
  requireHub(r.outcome==='success' && r.role==='act' && r.workerSha256===spec.workers[hub] && r.action===action && r.run===run &&
    r.machine===hub && r.nonce===child.nonce && r.artifacts.some(a=>same(a,sync.ref.artifact)) &&
    privateBytes(file('exit.json'),1024).equals(encode({pid:owner.pid,exit:0,digest:digest(receipt)})),'sync-exit');
  const raw=privateBytes(file('sync-result.json'),1048576),data=privateBytes(file('sync.json'),1048576),rows=strictFleetJson(data) as SyncRow[];
  requireHub(sync.ref.artifact.name==='sync.json' && data.length===sync.ref.artifact.bytes && digest(data)===sync.ref.artifact.sha256 &&
    Array.isArray(rows) && rows.length===spec.machines.length-1 && rows.every(row=>row.code===0) &&
    spec.machines.every(m=>m===hub || rows.some(row=>row.machine===m)) && data.equals(encode(strictFleetJson(raw))),'sync-drain');
  const closure=encode({run,action,parent,claim:digest(claim.bytes),receipt:digest(receipt),drained:digest(raw),sync});
  return {sync,rows,closure,path:file('sync-closed.json')};
}

function closedSync(site:Site,state:MigrationState,parent:string){
  const {path,closure}=settled(site,state,parent);
  requireHub(privateBytes(path,8192).equals(closure),'sync-closure');
  return digest(closure);
}

/** Distribution is not a seal. Check the spent v14 grant on both sides of
 * a fresh site census, without issuing a new grant or another sync. */
export function conversionSeal(site:Site,channel:HubChannel,head:()=>Promise<MigrationState>):import('./deploy-ledger-repeat').RepeatPorts['sealed'] {
  return async(d,machine)=>{
    const before=await head(),{spec}=before;
    const prepare=before.roots.filter(r=>r.intent.step==='prepare' && r.result?.kind==='success');
    requireHub(before.specSha256===d.run.specSha256 && same(spec.cut,d.cut) && spec.cut.mode==='apply' &&
      before.outcome==='active' && !before.firstApply && !before.applyIntent && before.progress.plan && !before.progress.converted &&
      !before.events.some(e=>e.kind==='revoke-permits') && prepare.length===1 && spec.machines.includes(machine) &&
      before.roots.some(r=>r.intent.step==='convert' && !r.result),'conversion-seal');
    const parent=prepare[0].intent.action,closure=closedSync(site,before,parent);
    const {proof}=await readCold(channel,before,machine,randomUUID());
    const after=await head();
    requireHub(before.specSha256===after.specSha256 && before.revision===after.revision &&
      closedSync(site,after,parent)===closure && Date.now()<proof.expiresAt,'conversion-seal-drift');
  };
}

/** A revoked journal cannot issue a new sync. Reopen the old claim rather
 * than inferring drain from a completed prepare or a failed child. */
export function requireSyncRevoked(site:Site,state:MigrationState):{action:string;closure:string}|null {
  const {run,hub}=state.spec,children=state.children.filter(c=>c.verb==='db:sync');
  requireHub(site.role==='hub' && site.machine===hub && state.events.some(e=>e.kind==='revoke-permits') &&
    children.length<=1 && !state.firstApply && !state.applyIntent,'sync-revocation');
  const child=children[0];
  if(child?.result?.outcome==='success'){
    return {action:child.action,closure:closedSync(site,state,child.parent)};
  }
  const indexes=state.children.filter(c=>c.verb==='pin:backup-a' && c.target===hub && c.result?.outcome==='success');
  requireHub(indexes.length<=1 && (!child || child.result?.outcome==='failed' && indexes.length===1 &&
    indexes[0].parent===child.parent && same(indexes[0].result?.pin,child.input)),'sync-unsettled');
  for(const index of indexes){
    const file=artifactPath(site,run,index.action,'act','sync-claimed.json');
    requireHub(!lstatSync(file,{throwIfNoEntry:false}),'sync-unsettled');
  }
  return null;
}

export function physicalDelivery(channel:HubChannel,spec:MigrationSpec,site:Site,cohort:ScopeDocument['cohort'],
  head:()=>Promise<MigrationState>):Omit<DeliveryPorts,'publish'>{
  const {hub,run}=spec;
  async function current(d?:Driver){
    const state=await head();
    requireHub(site.role==='hub' && site.machine===hub && same(spec,state.spec) && (!d || d.run.specSha256===state.specSha256 &&
      same(d.cut,spec.cut) && same([...d.sites].sort(),[...spec.machines].sort())),'sync-head');
    prepare(state);return state;
  }
  async function observation(d:Driver,machine:Machine,kind:'handler'|'cohort'|'sync-status'){
    const state=await current(d),source=result(state,machine,kind==='sync-status'?'db:sync':'db:backup-a');
    const reply=await channel.refresh(machine,{kind,source,nonce:randomUUID()},state.revision);
    requireHub(reply.kind===kind && reply.pin.ref.artifact.name===`${kind}.json`,'sync-observation');
    return reply.pin;
  }
  async function cold(machine:Machine,d?:Driver){return (await readCold(channel,await current(d),machine,randomUUID())).cold;}
  async function settledCohort(d:Driver){
    const state=await current(d),local=settled(site,state);
    // A strict independent census rejects any remaining v14 handler, writer
    // or open store. Don't let a late read overlap the next attempt.
    const results=await Promise.allSettled(spec.machines.map(machine=>readCold(channel,state,machine,randomUUID())));
    for(const row of results)if(row.status==='rejected')throw row.reason;
    const after=await current(d);
    requireHub(after.revision===state.revision && settled(site,after).closure.equals(local.closure),'sync-drift');
    return {...local,peersGone:spec.machines.filter(m=>m!==hub)};
  }
  return {
    now:Date.now,context:async d=>context(channel.fresh,await current(d),cohort),
    fresh:(d,machine)=>cold(machine,d),cold:target=>cold(target.machine),readPin:(_,pin)=>channel.fresh(pin),
    cohort:d=>observation(d,hub,'cohort'),provision:(d,machine)=>observation(d,machine,'handler'),
    async prior(d){
      const state=await current(d),index=result(state,hub,'pin:backup-a');
      return state.children.some(c=>c.verb==='db:sync') || state.planned.some(c=>c.verb==='db:sync') ||
        lstatSync(artifactPath(site,run,index.ref.from.action,'act','sync-claimed.json'),{throwIfNoEntry:false})?'existing':'unpublished';
    },
    async syncRows(d){return settled(site,await current(d)).rows;},
    async statuses(d,windows){
      requireHub(same(settled(site,await current(d)).rows,windows),'sync-windows');
      const ref=await observation(d,hub,'sync-status');
      return {ref,rows:strictFleetJson(await channel.fresh(ref)) as SyncStatus[]};
    },
    async settle(d){
      try{await settledCohort(d);return 'gone';}catch{return 'unknown';}
    },
    async close(d){
      const {path,closure}=await settledCohort(d);
      if(!lstatSync(path,{throwIfNoEntry:false}))publishEvidence(path,closure);
      requireHub(privateBytes(path,8192).equals(closure),'sync-closure');
    },
    async gone(d,machines){
      const {path,closure,sync,peersGone}=await settledCohort(d);
      requireHub(same([...machines].sort(),[...spec.machines].sort()) && privateBytes(path,8192).equals(closure),'sync-closure');
      const proof={drained:true,revoked:true,hubGone:true,peersGone};
      return {proof,ref:publish(site,spec,hub,sync.ref.from.action,randomUUID(),'sync-exit.json',proof)};
    },
  };
}
