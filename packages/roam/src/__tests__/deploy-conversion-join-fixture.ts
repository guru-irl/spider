import * as upgrade from '../ledger-upgrade';
import * as checking from '../ledger-upgrade-check';
import {privateBytes} from '../fleet-observe';
import {createHash} from 'node:crypto';
import fs,{chmodSync,copyFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {dirname,join} from 'node:path';
import nodeUrl from 'node:url';
import {vi} from 'vitest';
import {createReplica} from '../../../db-core/src/__tests__/roam-v14-replica';
import {openJournal} from '../journal';
import {artifactPath,canonicalJson,type Site,type Artifact} from '../deploy-wire';
import type {MigrationState,MigrationLog,ChildVerb,Pin} from '../fleet-migration';
import type {At,Cold,Ref} from '../deploy-migration';
import type {ScopeDocument,PlanScope} from '../deploy-cut-approval';
import {backup,candidatePorts,verifyBackupSet,type Inventory} from '../deploy-ledger-backup';
import {collectPart,makePlan,type LedgerPlan} from '../deploy-ledger-plan';
import {confirmedManifest,preflightPlan,releaseDigest,runLedgerUpgradeCli,upgradeLocal} from '../ledger-upgrade';
import {observeConversion} from '../deploy-ledger-observe';
import {reopenPlan} from '../deploy-ledger-write-worker';

export type ScanFault='replaced backup B'|'owner before read'|'owner after read'|'journal changed during read'|
  'restarter before read'|'restarter after read'|'store WAL'|'changed distributed plan'|'wrong local plan member'|'foreign backup reply';

export type ConversionDisks={
  sites:Record<string,Site>;
  release:ReturnType<typeof releaseDigest>;
  limits:{partBytes:number;planBytes:number};
  parts:Record<string,Artifact>;
  inventory:Record<string,Inventory>;
  prepare(log:MigrationLog,scope:ScopeDocument,inputs:Map<string,Buffer>):Promise<{
    plan:LedgerPlan;units:Awaited<ReturnType<typeof reopenPlan>>['units'];
  }>;
  scan(state:MigrationState,scope:ScopeDocument,machine:string,nonce:string,current:()=>Promise<MigrationState>,
    sample:Cold,fault?:ScanFault):ReturnType<typeof observeConversion>;
  apply(machine:string,plan:LedgerPlan):Promise<void>;
  copyPlan(plan:LedgerPlan,action:string):void;
  directory(machine:string,at:At):void;
  path(machine:string,ref:Ref):string;
  storeDigests():string[];
};
const digest=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const limits={partBytes:1048576,planBytes:1048576};
const privateFile={flag:'wx',mode:0o600};
const cold:Cold=async()=>({census:{homes:[],writers:{name:'writers.json',bytes:1,sha256:'a'.repeat(64)},
  turns:[],busy:[],unknown:0,strictness:'migration',valid:true},restarters:{ok:true,strictness:'migration'}});

// Each participant gets the same sealed bytes. Share only immutable plan
// decoding within this case, never observations, backups or journal reads.
function immutable<T>(value:T):T {
  if(value && typeof value==='object' && !Object.isFrozen(value)){
    Object.freeze(value);
    for(const child of Object.values(value))immutable(child);
  }
  return value;
}
function sharePlanDecoding(pkg:string){
  const decode=upgrade.confirmedManifest,confirm=checking.confirmUpgrade;
  type Bundle=ReturnType<typeof decode>;
  const decoded=new Map<string,Bundle>(),confirmed=new WeakMap<Bundle,ReturnType<typeof confirm>>();
  const manifest=vi.spyOn(upgrade,'confirmedManifest').mockImplementation((source,plan)=>{
    const key=[digest(privateBytes(source,limits.planBytes)),digest(privateBytes(plan,limits.planBytes)),releaseDigest(pkg)].join(':');
    const saved=decoded.get(key);
    if(saved)return saved;
    const result=immutable(decode(source,plan));
    decoded.set(key,result);
    return result;
  });
  const replay=vi.spyOn(checking,'confirmUpgrade').mockImplementation((bundle,cohort,hash,homes)=>{
    if(homes.length || ![...decoded.values()].includes(bundle))return confirm(bundle,cohort,hash,homes);
    const saved=confirmed.get(bundle);
    if(saved && bundle.cohort===cohort && saved.files[0]?.manifest===hash)return saved;
    const result=immutable(confirm(bundle,cohort,hash,homes));
    confirmed.set(bundle,result);
    return result;
  });
  return ()=>{replay.mockRestore();manifest.mockRestore();};
}

/** The planner and the site both measure the same disposable release. */
export async function withConversionDisks(root:string,machines:string[],hub:string,
    run:(disks:ConversionDisks)=>Promise<void>):Promise<void>{
  const pkg=join(root,'release'),entry=join(pkg,'dist/roam/cli-main.mjs');
  mkdirSync(dirname(entry),{mode:0o700,recursive:true});
  writeFileSync(join(pkg,'package.json'),JSON.stringify({name:'@guru-irl/spider',version:'1.2.3'}),privateFile);
  writeFileSync(join(dirname(entry),'cli.mjs'),'entry',privateFile);writeFileSync(entry,'main',privateFile);
  const original=nodeUrl.fileURLToPath;
  const spy=vi.spyOn(nodeUrl,'fileURLToPath').mockImplementation((value,options)=>
    String(value).endsWith('/packages/roam/src/ledger-upgrade.ts')?entry:original(value,options));
  // This test reads real files, but does not simulate a power loss. Suppress
  // flushes only on descriptors opened under this case's disposable checkout.
  const dir=dirname(root),fds=new Set<number>();
  const {openSync,closeSync,fsyncSync}=fs;
  const open=vi.spyOn(fs,'openSync').mockImplementation((file,flags,mode)=>{
    const fd=openSync(file,flags,mode);
    if(typeof file==='string' && file.startsWith(`${dir}/`))fds.add(fd);
    return fd;
  });
  const close=vi.spyOn(fs,'closeSync').mockImplementation(fd=>{fds.delete(fd);closeSync(fd);});
  const flush=vi.spyOn(fs,'fsyncSync').mockImplementation(fd=>{if(!fds.has(fd))fsyncSync(fd);});
  const restorePlan=sharePlanDecoding(pkg);
  try{
    syncBuiltinESMExports();
    vi.stubEnv('SPIDER_GLOBAL_ROOT',root);vi.stubEnv('TMPDIR',dir);
    await run(conversionDisks(root,machines,hub,releaseDigest(pkg)));
  }finally{
    restorePlan();flush.mockRestore();close.mockRestore();open.mockRestore();spy.mockRestore();syncBuiltinESMExports();
  }
}

function conversionDisks(root:string,machines:string[],hub:string,release:ReturnType<typeof releaseDigest>):ConversionDisks{
  const sites:Record<string,Site>={},inventory:Record<string,Inventory>={};
  for(const machine of machines){
    const globalRoot=machine===hub?root:join(dirname(root),machine),roam=join(globalRoot,'roam');
    mkdirSync(roam,{mode:0o700,recursive:true});
    if(machine!==hub){
      writeFileSync(join(roam,'machine.json'),JSON.stringify({machineId:machine}),privateFile);
      writeFileSync(join(roam,'config.json'),JSON.stringify({enabled:true,role:'box',machineId:machine,hubMachineId:hub,coreUnit:'fixture.service'}),privateFile);
    }
    const legacy=createReplica('global',machine),store=join(globalRoot,'spider.db');
    legacy.db.exec('UPDATE roam_meta SET capture_enabled=1');
    legacy.db.close();copyFileSync(join(legacy.root,'store.db'),store);chmodSync(store,0o600);
    openJournal(join(roam,'journal.db'));
    const sources={version:1 as const,machine,globalRoot,projects:[],repos:[],additional:[],transcriptRoots:[]};
    const body={sources,stores:[store],state:[],replyBytes:limits.planBytes};
    inventory[machine]={...body,digest:digest(Buffer.from(canonicalJson(body)))};
    sites[machine]={machine,role:machine===hub?'hub':'box',root:globalRoot,agentDir:globalRoot,runDir:join(roam,'deploy/runs')};
  }
  const file=(machine:string,at:At,name:string)=>artifactPath(sites[machine],at.run,at.action,at.slot,name);
  function directory(machine:string,at:At){mkdirSync(dirname(file(machine,at,'result.json')),{mode:0o700,recursive:true});}
  const path=(machine:string,ref:Ref)=>file(machine,ref.from,ref.artifact.name);
  const storeDigests=()=>machines.map(m=>digest(readFileSync(inventory[m].stores[0])));
  const backups:Record<string,PlanScope['backups'][string]>={};
  const distributions:Record<string,At>={};
  const parts:Record<string,Artifact>={};
  async function prepare(log:MigrationLog,scope:ScopeDocument,inputs:Map<string,Buffer>){
    const {run}=log.spec;
    // Use the actual reserved actions, including the local distribution slots.
    function producer(machine:string,verb:ChildVerb){
      const reservation=log.journal.map(row=>row.event).find(e=>e.kind==='reserve' && e.target===machine && e.verb===verb);
      if(reservation?.kind!=='reserve')throw Error(`missing ${verb}`);
      const result=log.journal.map(row=>row.event).find(e=>e.kind==='result' && e.action===reservation.action);
      if(result?.kind!=='result' || result.outcome!=='success')throw Error(`missing ${verb} result`);
      directory(machine,result.pin.ref.from);return result;
    }
    for(const m of machines){
      const capture=async(generation:'A'|'B')=>{
        const {ref}=producer(m,generation==='A'?'db:backup-a':'db:backup-b').pin;
        const ports=candidatePorts(sites[m],ref.from,generation,cold,'capture');
        ref.artifact=await backup(sites[m],inventory[m],generation,ports,ref.from);
        inputs.set(ref.artifact.sha256,readFileSync(path(m,ref)));
        return ref;
      };
      backups[m]={a:await capture('A'),b:await capture('B')};
    }
    const bound={cohort:machines,limits:scope.limits,backups};
    const collected:Pin[]=[];
    for(const m of machines){
      const {pin}=producer(m,'db:collect');
      parts[m]=pin.ref.artifact=await collectPart(sites[m],inventory[m],`ledger-${run}`,'first',pin.ref.from,bound);
      inputs.set(parts[m].sha256,readFileSync(path(m,pin.ref)));collected.push(pin);
    }
    const summary=producer(hub,'db:plan'),from=summary.pin.ref.from;
    const plan=await makePlan(sites[hub],collected,limits.planBytes,{
      confirm:confirmedManifest,plan:runLedgerUpgradeCli,materialize:async p=>path(p.machine,p.ref),
      verifyB:async(m,{b})=>verifyBackupSet(sites[m],b,inventory[m].stores,candidatePorts(sites[m],b.from,'B',cold,'readback'),b.from),
    },from,bound);
    const data=Buffer.from(canonicalJson(plan));
    summary.summary=plan;
    summary.pin.ref.artifact={name:'summary.json',sha256:digest(data),bytes:data.length};
    inputs.set(digest(data),data);
    for(const m of machines){
      const {ref}=producer(m,'db:distribute').pin;
      distributions[m]=ref.from;ref.artifact=plan.plan;
      for(const artifact of [plan.plan,plan.manifest]){
        const data=readFileSync(file(hub,from,artifact.name));inputs.set(artifact.sha256,data);
        writeFileSync(file(m,ref.from,artifact.name),data,privateFile);
      }
    }
    return {plan,...await reopenPlan(sites[hub],plan,from)};
  }
  function copyPlan(plan:LedgerPlan,action:string){
    const from={run:distributions[hub].run,action,slot:'act'};
    directory(hub,from);
    for(const artifact of [plan.plan,plan.manifest])copyFileSync(file(hub,distributions[hub],artifact.name),file(hub,from,artifact.name));
  }
  async function apply(machine:string,plan:LedgerPlan){
    const site=sites[machine],reopened=await reopenPlan(site,plan,distributions[machine]);
    const local=preflightPlan(reopened.paths.manifest,reopened.bundle,plan.cohort,plan.confirm,[],site.root,true);
    upgradeLocal(local.localFiles,hub,local.localContext,local.format,local.checkJournal);
  }
  async function scan(state:MigrationState,scope:ScopeDocument,machine:string,nonce:string,current:()=>Promise<MigrationState>,
      sample:Cold,fault?:ScanFault){
    const other=machines.find(m=>m!==machine)!;
    // A misrouted site's real plan preflight selects the other local member.
    const site=fault==='wrong local plan member'?{...sites[other],machine}:sites[machine];
    const producer=state.children.find(c=>c.step==='convert' && c.target===machine && c.verb==='db:inventory')?.result;
    if(producer?.outcome!=='success')throw Error('missing conversion inventory');
    const at=producer.pin.ref.from,b=backups[machine].b;
    if(fault==='replaced backup B')writeFileSync(file(machine,b.from,'entry-0'),'replaced');
    if(fault==='changed distributed plan'){
      const target=file(machine,distributions[machine],'plan.json'),data=readFileSync(target);
      data[0]^=1;writeFileSync(target,data);
    }
    if(fault==='wrong local plan member'){
      for(const origin of [at,distributions[machine]]){
        directory(other,origin);
        for(const name of origin===at?[producer.pin.ref.artifact.name]:['manifest.json','plan.json'])
          copyFileSync(file(machine,origin,name),file(other,origin,name));
      }
    }
    let readingBackup=false;
    const ports=candidatePorts(sites[machine],b.from,'B',async(s,a)=>{
      if(!readingBackup && fault==='store WAL')writeFileSync(`${inventory[machine].stores[0]}-wal`,'late writer',privateFile);
      if(!readingBackup && fault==='journal changed during read'){
        const journal=join(site.root,'roam/journal.db'),data=readFileSync(journal);data[63]^=1;writeFileSync(journal,data);
      }
      readingBackup=true;return cold(s,a);
    },'readback');
    const row=await observeConversion({site,state,scope,current},{backupPorts:ports,async cold(s,a){
      const result=await sample(s,a);
      if(fault===(readingBackup?'owner after read':'owner before read')){
        result.census.homes[0].owner={pid:42,birth:'returned'};
      }
      if(fault===(readingBackup?'restarter after read':'restarter before read')){
        return {...result,restarters:{ok:false,reason:'terminal-drift',strictness:'migration'}};
      }
      return result;
    }},at,nonce);
    return fault==='foreign backup reply'?{...row,backup:backups[other].b}:row;
  }
  return {sites,release,prepare,scan,apply,copyPlan,limits,parts,inventory,directory,path,storeDigests};
}
