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
