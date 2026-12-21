import {checkedHubCut} from '@spider/db-core/roam/upgrade-evidence';
import type {Pin as Holder,Plan,Sha,HomeCut} from '@spider/db-core/roam/upgrade-contracts';
import {assertReleased,checkDelivery} from './ledger-upgrade-sync';
import {join} from 'node:path';
import {openDbReadOnly,SCHEMA_VERSION,type Db} from '@spider/db-core';
import {readScopedStoreIdentity,scopedFileIdentity} from '@spider/db-core/roam/scoped-prefix';
import {readBinding,readPlan,readRoot} from '@spider/db-core/roam/upgrade-state';
import {confirmedHubCuts,readLedgerAck,type HubCuts,localLedgerHolds,type ReadyPorts,type SiteReadback} from './deploy-ledger';
import {requireConverted} from './deploy-migration-install';
import {unitFileId} from './deploy-hub-committed';
import {randomUUID} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {canonicalJson} from './deploy-wire';
import type {At} from './deploy-migration';
import type {TrialWorkerIO} from './deploy-trial-worker';
import type {RetainedSite} from './deploy-site-record';
import type {HubChannel} from './deploy-hub-channel';
import type {MigrationJournal} from './fleet-migration';
import type {ApplyPorts} from './deploy-ledger-apply';
import {readSiteArtifact,reserveObservation} from './deploy-site-fence';
import {verifyRetiredInventoryFiles,type Inventory} from './deploy-ledger-sources';
import {verifyBackupSet} from './deploy-ledger-backup';
import {distributedPlan,priorHomes,reopenPlan} from './deploy-ledger-write-worker';
import {sealedPlan} from './deploy-ledger-repeat-journal';
import {readBound} from './deploy-ledger-receipts';
import {localFileStatus,preflightPlan,verifyCommittedFile} from './ledger-upgrade';
import {requireMigrationQuiet} from './deploy-roster';
import {requireMigrationRestarters} from './deploy-inhibit';

type Files=Awaited<ReturnType<ApplyPorts['observe']>>;
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
function check(ok:unknown):asserts ok {if (!ok) throw Error('apply-scan-unverified');}
export async function observeConversion(record:Pick<RetainedSite,'site'|'state'|'scope'|'current'>,
    p:Pick<TrialWorkerIO['preparation'],'cold'|'backupPorts'>,at:At,nonce:string):Promise<{machine:string;nonce:string;run:string;specSha256:string;revision:number;plan:string;inventory:import('./deploy-migration').Ref;backup:import('./deploy-migration').Ref;files:Files}>{
  const {site,state,scope}=record,{machine}=site,{spec}=state;
  check(state.progress.plan && state.roots.some(r=>r.intent.step==='convert' && !r.result) && !state.progress.converted);
  const {plan,scope:bound}=sealedPlan(state,scope);
  const inventory=state.children.find(c=>c.verb==='db:inventory' && c.step==='convert' && c.target===machine)?.result;
  check(inventory?.outcome==='success');
  const input=readBound(inventory.pin.ref,readSiteArtifact(site,inventory.pin.ref,64*1024*1024)) as Inventory;
  async function quiet(){
    const head=await record.current();check(head.revision===state.revision && head.specSha256===state.specSha256);
    const {census,restarters}=await p.cold(site,reserveObservation(site,at));
    requireMigrationQuiet(census);requireMigrationRestarters(restarters);
    verifyRetiredInventoryFiles(input.retired);
  }
  await quiet();
  const reopened=await reopenPlan(site,plan,distributedPlan(state,machine,plan).ref.from);
  const homes=await priorHomes(state,site,plan,reopened);
  const local=preflightPlan(reopened.paths.manifest,reopened.bundle,plan.cohort,plan.confirm,homes,site.root,true);
  check(local.machine===machine && local.planDigest===plan.confirm && local.releaseDigest===spec.cut.release);
  const files:Files=local.localFiles.map(f=>{
    const file=f.inventory.file.path;
    if(localFileStatus(f,spec.hub,local.localContext,local.format)==='untouched')return {file,machine,state:'untouched'};
    const cutover=local.localContext.find(c=>c.target.path===file)?.source.cutoverDigest;
    const {backup}=verifyCommittedFile(f,spec.hub,false,cutover,local.format,true);
    const stat=lstatSync(backup.path);
    check(stat.isFile() && stat.nlink===1 && stat.size>0);
    return {file,machine,state:'committed',schema:15,backup:{name:'backup.db',bytes:stat.size,sha256:backup.sha256}};
  });
  const untouched=files.filter(f=>f.state==='untouched').map(f=>f.file);
  const backup=bound.backups[machine].b;
  await verifyBackupSet(site,backup,[...new Set([...untouched,...input.state,...input.sources.transcriptRoots])],p.backupPorts,reserveObservation(site,at));
  local.checkJournal();await quiet();
  return {machine,nonce,run:spec.run,specSha256:state.specSha256,revision:state.revision,plan:plan.confirm,
    inventory:inventory.pin.ref,backup,files};
}

/** Each scan is an authenticated site read. Consume its backup and retirement coverage exactly once. */
export function physicalScan(record:MigrationJournal,channel:HubChannel):Pick<ApplyPorts,'observe'|'verifyBackupSet'|'verifyRetired'> {
  const samples=new Map<string,Awaited<ReturnType<typeof observeConversion>>>(),checked=new Set<string>();
  return {
    async observe(d,{plan}){
      samples.clear();checked.clear();
      const state=await record.read();check(state.specSha256===d.run.specSha256);
      for(const machine of state.spec.machines){
        const nonce=randomUUID(),response=await channel.refresh(machine,{kind:'conversion',nonce},state.revision);
        check(response.kind==='conversion' && response.pin.ref.artifact.name==='conversion.json');
        const row=readBound(response.pin.ref,await channel.fresh(response.pin)) as Awaited<ReturnType<typeof observeConversion>>;
        check(row.machine===machine && row.run===state.spec.run && row.nonce===nonce && row.specSha256===state.specSha256 &&
          row.revision===state.revision && row.plan===plan.confirm && row.files.every(f=>f.machine===machine) &&
          state.children.some(c=>c.target===machine && c.verb==='db:inventory' && c.step==='convert' && c.result?.outcome==='success' && same(c.result.pin.ref,row.inventory)) &&
          state.children.some(c=>c.target===machine && c.verb==='db:backup-b' && c.result?.outcome==='success' && same(c.result.pin.ref,row.backup)));
        samples.set(machine,row);
      }
      check((await record.read()).revision===state.revision);
      return [...samples.values()].flatMap(row=>row.files);
    },
    async verifyBackupSet(machine,untouched){
      const row=samples.get(machine);
      check(row && !checked.has(machine) && same(row.files.filter(f=>f.state==='untouched').map(f=>f.file).sort(),[...untouched].sort()));
      checked.add(machine);
    },
    async verifyRetired(plan){
      const state=await record.read();
      check(state.spec.machines.every(m=>checked.has(m) && samples.get(m)?.plan===plan.confirm && samples.get(m)?.revision===state.revision));
      samples.clear();checked.clear();
    },
  };
}

function readback(ok:unknown):asserts ok {if(!ok)throw Error('ledger-readback-unverified');}

/** Reopen the receiver's own proof on every site. The hub global database
 * also retains the copy from each planned holder, including empty stores. */
export function checkHealthReceipts(db:Db,plan:Plan,local:Holder,manifest:Sha,generation:Sha,roots:readonly HomeCut[],cuts:HubCuts):void{
  const identity=({machine,key,instance,stream}:Holder)=>({kind:'present',instance,store:{machineId:machine,storeKey:key,stream}});
  const catalog=local.machine===plan.hub && local.key==='global';
  readback(same(readScopedStoreIdentity(db),identity(local)) && plan.holders.some(h=>same(h,local)) && (!catalog || same(readPlan(db),plan)));
  for(const holder of catalog?plan.holders:[local]){
    const {key,machine}=holder,ack=readLedgerAck(db,key,machine,cuts);
    const expected=roots.filter(r=>r.project===key);
    if(!ack || !same(ack.receiver,identity(holder)) || ack.manifest!==manifest || ack.generation!==generation ||
       ack.entries.length!==expected.length)throw Error('ledger-ack-unverified');
    for(const {root} of expected){
      const entry=ack.entries.find(e=>e.root===root);
      readback(entry?.kind==='verified');
      if(catalog){
        const release=assertReleased(db,key,root);
        readback(release.generation===generation && release.result===entry.result);
      }else{
        const proof=readRoot(db,key,root);
        const value=proof.kind==='home'?proof.value:proof.kind==='waiting'?proof.expected:null;
        readback(value && value.result===entry.result && value.rows===entry.rows);
      }
    }
  }
}
/** Reopen only the local members of the distributed plan. The path and
 * identity must agree before SQLite sees the file and again after close. */
export async function readConvertedStores(record:Pick<RetainedSite,'site'|'state'|'scope'|'current'>,phase:'ready'|'published'='ready'):Promise<Omit<SiteReadback,'doctor'>>{
  const {site,state,scope}=record,{machine}=site;
  async function current(){
    const head=await record.current();
    requireConverted(head,machine);
    readback(head.revision===state.revision && head.specSha256===state.specSha256 &&
      head.roots.some(r=>r.intent.step==='ready' && (phase==='ready'?!r.result:head.progress.ready && r.result?.kind==='success')) && !head.events.some(e=>e.kind==='revoke-permits'));
  }
  await current();
  const {plan}=sealedPlan(state,scope);
  readback(plan.confirm===state.applyIntent?.plan && plan.release===state.spec.cut.release);
  const {files,units,bundle}=await reopenPlan(site,plan,distributedPlan(state,machine,plan).ref.from);
  const local=files.filter(f=>f.machine===machine),own=units.filter(u=>u.machine===machine);
  readback(local.length>0 && local.length===own.length && local.filter(f=>f.inventory.scope==='global').length===1);
  function identity(f:typeof local[number]){
    const file=f.inventory.file;
    readback(f.globalRoot===site.root && f.manifest===plan.confirm && f.release===plan.release &&
      (f.inventory.scope!=='global' || file.path===join(site.root,'spider.db')) &&
      scopedFileIdentity(file.path).instance===file.instance && lstatSync(file.path).isFile());
  }
  for(const f of local)identity(f);
  let localUpgradeHolds:number|undefined;
  const holders=files.find(f=>f.plan)?.plan,roots=local.flatMap(f=>f.roots);
  const cuts=phase==='published'?confirmedHubCuts(files,state.spec.hub):undefined;
  const observed=local.map(f=>{
    const path=f.inventory.file.path,unit=own.find(u=>u.files.includes(path));readback(unit);
    identity(f);
    const db=openDbReadOnly(path);readback(db);
    try{
      const row=db.raw.transaction(()=>{
        const binding=readBinding(db),schema=Number(db.pragma('user_version'));
        readback(binding && binding.generation===f.generation && binding.hub===state.spec.hub && schema===SCHEMA_VERSION);
        if(machine!==state.spec.hub){
          const hub=checkedHubCut(f,state.spec.hub);
          readback(binding.hubCut && canonicalJson(binding.hubCut)===canonicalJson(hub));
          checkDelivery(db,hub);
        }
        if(cuts){
          const holder=holders?.holders.find(h=>h.machine===machine && h.instance===f.inventory.file.instance);
          readback(holders && holders.hub===state.spec.hub && holder && holder.key===f.inventory.storeKey);
          checkHealthReceipts(db,holders,holder,f.manifest,f.generation,roots,cuts);
        }
        if(f.inventory.scope==='global')localUpgradeHolds=localLedgerHolds(db,bundle);
        return {id:unitFileId(unit),schema,generation:binding.generation};
      }).deferred();
      return row;
    }finally{db.close();identity(f);}
  });
  await current();
  for(const f of local)identity(f);
  readback(localUpgradeHolds!==undefined);
  return {machine,generation:observed[0].generation,files:observed,reader:{minSchema:SCHEMA_VERSION,maxSchema:SCHEMA_VERSION},localUpgradeHolds};
}

export function siteReadback(record:Pick<MigrationJournal,'read'>,channel:Pick<HubChannel,'refresh'|'fresh'>):ReadyPorts['readSite']{
  return async(d,machine,expected)=>{
    const state=await record.read(),nonce=randomUUID();
    readback(state.specSha256===d.run.specSha256 && state.applyIntent?.plan===expected.manifest &&
      state.roots.some(r=>r.intent.step==='ready' && !r.result));
    const result=await channel.refresh(machine,{kind:'ledger',nonce},state.revision);
    readback(result.kind==='ledger' && result.pin.machine===machine && result.pin.ref.from.run===state.spec.run &&
      result.pin.ref.from.slot===`observe-${nonce.replaceAll('-','')}` && result.pin.ref.artifact.name==='ledger.json');
    const value=readBound(result.pin.ref,await channel.fresh(result.pin)) as {version:number;run:string;specSha256:string;
      revision:number;nonce:string;plan:string;readback:SiteReadback};
    const head=await record.read();
    readback(value.version===1 && value.run===state.spec.run && value.specSha256===state.specSha256 && value.revision===state.revision &&
      head.revision===state.revision && head.specSha256===state.specSha256 && value.nonce===nonce && value.plan===expected.manifest &&
      value.readback.machine===machine && Array.isArray(value.readback.doctor) &&
      value.readback.doctor.every(row=>row.severity==='info' || row.severity==='warning' || row.severity==='block'));
    return value.readback;
  };
}
