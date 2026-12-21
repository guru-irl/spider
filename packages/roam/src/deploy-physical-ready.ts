import {createHash,randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {openDbReadOnly,type Db} from '@spider/db-core';
import {confirmedCut} from '@spider/db-core/roam/upgrade-evidence';
import {readBinding} from '@spider/db-core/roam/upgrade-state';
import {scopedFileIdentity} from '@spider/db-core/roam/scoped-prefix';
import type {CheckedFile} from '@spider/db-core/roam/upgrade-contracts';
import {checkDelivery} from './ledger-upgrade-sync';
import {probeV0Control,requestV0Services} from './relocate/service';
import {inertNotice} from './deploy-legacy-shim';
import {readCold} from './deploy-hub-bindings';
import {readBound} from './deploy-ledger-receipts';
import {reopenPlan} from './deploy-ledger-write-worker';
import type {LedgerPlan} from './deploy-ledger-plan';
import {confirmedHubCuts,ledgerReaders,type Driver,type ReadyPorts,type Pin} from './deploy-ledger';
import type {SiteReadiness} from './deploy-preflight';
import type {HubChannel} from './deploy-hub-channel';
import type {MigrationJournal} from './fleet-migration';
import {canonicalJson,strictFleetJson,type Site} from './deploy-wire';

const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
function check(ok:unknown):asserts ok {if(!ok)throw Error('publication-unverified');}
type PhysicalReady=Pick<ReadyPorts,'installed'|'verifyCohortInstall'|'cold'|'health'|'awaitSync'|'withHub'|'verifyDelivery'>;

function withStore<T>(file:CheckedFile,read:(db:Db)=>T):T {
  const {path,instance}=file.inventory.file;
  check(scopedFileIdentity(path).instance===instance);
  const db=openDbReadOnly(path);check(db);
  try{
    check(readBinding(db)?.generation===file.generation);
    return read(db);
  }finally{db.close();check(scopedFileIdentity(path).instance===instance);}
}

export function physicalReady(hub:Site,journal:Pick<MigrationJournal,'read'>,channel:HubChannel):PhysicalReady {
  async function authority(d:Driver){
    const state=await journal.read(),{spec}=state;
    check(spec.hub===hub.machine && hub.role==='hub' && state.outcome==='active' && spec.cut.mode==='apply' &&
      state.specSha256===d.run.specSha256 && state.firstApply && state.applyIntent && state.progress.converted && !state.progress.ready &&
      state.roots.some(r=>r.intent.step==='ready' && r.intent.target===hub.machine && !r.result) &&
      !state.events.some(e=>e.kind==='revoke-permits'));
    return state;
  }
  async function installed(d:Driver):Promise<Pin[]>{
    const state=await authority(d),{spec}=state;
    const rows=state.targets.map(({target:machine,history})=>{
      function claim(step:'install'|'verify'){
        const entries=history.filter(e=>e.intent.step===step && e.result?.kind==='success'),entry=entries[0];
        check(entries.length===1 && entry.result?.kind==='success');
        const q=channel.evidence.request(entry.intent.action);
        check(q.run===spec.run && q.target===machine && q.step===step && q.role==='act' && q.revision===entry.revision &&
          q.action===entry.intent.action && q.nonce===entry.nonce && q.specSha256===state.specSha256 && q.workerSha256===spec.workers[machine]);
        const {r,files}=channel.evidence.receipt(q),data=files.get('claim.json');
        check(data && r.effectSha256===entry.result.digest && sha(data)===entry.result.digest);
        const facts=strictFleetJson(data) as {run:string;step:string;revision:number;specSha256:string;generation:number;settingsSha256:string;
          filesSha256:string;releaseSha256:string;shimSha256:string;launchSha256:string;native:{ok:boolean;launchSha256:string}};
        check(facts.step===step && facts.revision===q.revision && facts.run===spec.run && facts.specSha256===state.specSha256 &&
          facts.filesSha256===q.workerSha256 && facts.releaseSha256===spec.releaseSha256 && facts.generation===spec.generations[machine] &&
          facts.settingsSha256===spec.settings[machine] && facts.shimSha256===sha(inertNotice(spec.run)) && facts.native?.ok===true &&
          facts.native.launchSha256===facts.launchSha256 && /^[a-f0-9]{64}$/.test(facts.launchSha256));
        const {step:_,revision,...binding}=facts;
        const pin:Pin={machine,ref:{from:{run:spec.run,action:q.action,slot:'act'},artifact:{name:'claim.json',bytes:data.length,sha256:entry.result.digest}}};
        return {pin,revision,binding};
      }
      const install=claim('install'),verify=claim('verify');
      check(install.revision<verify.revision && canonicalJson(install.binding)===canonicalJson(verify.binding));
      return {pin:install.pin,revision:install.revision,verified:verify.revision};
    }).sort((a,b)=>a.revision-b.revision);
    const last=rows.at(-1);
    check(last?.pin.machine===hub.machine && rows.length===spec.machines.length && rows.slice(0,-1).every(row=>row.verified<last.revision));
    return rows.map(row=>row.pin);
  }
  async function planFiles(d:Driver){
    const state=await authority(d),pin=state.progress.plan;check(pin && pin.machine===hub.machine);
    const plan=readBound(pin.ref,await d.read(hub.machine,pin.ref)) as LedgerPlan;
    check(plan.confirm===state.applyIntent?.plan && plan.release===state.spec.cut.release);
    const {files}=await reopenPlan(hub,plan,pin.ref.from);
    return files;
  }
  return {installed,
    async verifyCohortInstall(d,pins){
      const state=await authority(d),{spec}=state;
      for(let pass=0;pass<2;pass++){
        check(canonicalJson(await installed(d))===canonicalJson(pins));
        for(const {machine} of pins){
          await d.check();
          const began=Date.now(),result=await channel.refresh(machine,{kind:'readiness',nonce:randomUUID()},state.revision);
          check(result.kind==='readiness' && result.pin.machine===machine && result.pin.ref.artifact.name==='readiness.json');
          const row=readBound(result.pin.ref,await channel.fresh(result.pin)) as SiteReadiness;
          const stopped=spec.homes.filter(h=>h.machine===machine).map(h=>({...h,owner:null}));
          check(row.revision===state.revision && row.machine===machine && row.specSha256===state.specSha256 &&
            row.authoritySha256===spec.authoritySha256 && row.scopeSha256===spec.scopeSha256 &&
            row.workerSha256===spec.workers[machine] && row.settingsSha256===spec.settings[machine] && row.compatible===true && row.reserved===true &&
            'inhibited' in row && row.inhibited===true && row.routerHandoff===true && row.reloadDrain===true &&
            canonicalJson(row.homes)===canonicalJson(stopped) && Array.isArray(row.busy) && !row.busy.length &&
            Number.isSafeInteger(row.at) && row.at>=began && row.at<=Date.now() && Date.now()-row.at<=120000);
        }
      }
    },
    async cold(d,machine){return (await readCold(channel,await authority(d),machine,randomUUID())).cold;},
    async health(d){
      await authority(d);
      if(!await probeV0Control(hub.root,5000))throw Error('ledger-hub-unavailable');
    },
    async awaitSync(d){
      await authority(d);
      const result=await requestV0Services(hub.root).sync({});
      if(result.code!==0 || !result.value?.outcomes.every(row=>row.code===0))throw Error('ledger-sync-incomplete');
      await authority(d);
    },
    async withHub(d,expected,verify){
      const files=await planFiles(d),global=files.filter(f=>f.machine===hub.machine && f.inventory.scope==='global');
      check(global.length===1 && global[0].manifest===expected.manifest && global[0].inventory.file.path===join(hub.root,'spider.db'));
      const cuts=confirmedHubCuts(files,hub.machine);
      withStore(global[0],db=>verify(ledgerReaders(db,cuts)));
    },
    async verifyDelivery(d,store){
      const files=(await planFiles(d)).filter(f=>f.inventory.storeKey===store.key);
      const local=files.filter(f=>f.machine===hub.machine);check(local.length===1 && local[0].globalRoot===hub.root);
      withStore(local[0],db=>db.raw.transaction(()=>{
        for(const file of files)if(file.machine!==hub.machine)checkDelivery(db,confirmedCut(file.inventory));
      }).deferred());
    },
  };
}
