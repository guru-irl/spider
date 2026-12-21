import {readConvertedStores} from './deploy-ledger-observe';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runLocalDoctor,runLocalStatus} from './local-diagnostics';
import {createProductionHealthProvider} from './deploy-health';
import {requestV0Services} from './relocate/service';
import {privateBytes} from './fleet-observe';
import {sha} from './deploy-site-physical';
import {strictFleetJson,type Provider,type Site} from './deploy-wire';
import {restrictedService} from './deploy-restricted-service';
import {publicationPins,successorSource} from './deploy-publication-pins';
import type {RetainedSite} from './deploy-site-record';
import type {RoamStatus} from './diagnostics';

function check(ok:unknown):asserts ok {if(!ok)throw Error('ledger-health-unverified');}
export function checkPublishedHealth(doctor:Pick<Awaited<ReturnType<typeof runLocalDoctor>>,'enabled'|'diagnostics'>,
    status:RoamStatus,eligible:readonly string[],now:number,since:number):void{
  check(Number.isSafeInteger(since) && since>0 && since<=now && !status.warnings.length && doctor.enabled && !doctor.diagnostics.some(row=>row.severity==='block') && status.enabled && status.available && status.complete &&
    !status.homeConflicts.length && !status.diagnostics.some(row=>row.severity==='block') && !status.suspensions.length &&
    status.incompleteOperations?.length===0 && status.sourceCleanups?.length===0 && status.peers.length===eligible.length &&
    new Set(status.peers.map(row=>row.machineId)).size===eligible.length && status.peers.every(row=>eligible.includes(row.machineId) &&
      row.connected && !row.failure && row.backlog===0 && row.lastSyncAt!==null && row.lastSyncAt>=since && row.lastSyncAt<=now && now-row.lastSyncAt<=120000 &&
      row.observationAgeMs!==null && row.observationAgeMs>=0 && row.observationAgeMs<=120000 && now-row.observationAgeMs<=row.lastSyncAt));
}

export async function checkLocalHealth(record:RetainedSite):Promise<void>{
  const {site,approved,state}=record,source=successorSource(record);
  const health=state.targets.find(t=>t.target===site.machine)?.history.filter(e=>e.intent.step==='health' &&
    (!e.result || e.result.kind==='observe' || e.result.kind==='success'));
  check(health?.length===1);
  // A box has no configured outbound peers. Its proof is the local receiver's
  // durable acknowledgement, not an empty list of cached observations.
  check((await readConvertedStores(record,'published')).localUpgradeHolds===0);
  const pins=publicationPins(site,source.stage,source.approval,source.manifest,source.platforms,source.facts,source.facts.publication!.piVersion);
  const doctor=await runLocalDoctor({root:site.root,bundleUrl:pathToFileURL(join(pins.installed.installedRoot,'dist/extension.js')),loginShell:false});
  const now=Date.now(),status=runLocalStatus({root:site.root,now});
  checkPublishedHealth(doctor,status,site.role==='hub'?approved.machines.filter(m=>m!==site.machine):[],now,health[0].intentAt);
}

export function physicalHealth(record:RetainedSite,site:Site):Provider{
  const {state,run}=record,{spec}=state;
  async function service(){
    const ready=state.roots.find(row=>row.intent.step==='ready' && row.result?.kind==='success');
    check(ready && state.progress.ready && state.targets.every(t=>t.history.some(e=>e.intent.step==='resume' && e.result?.kind==='success')));
    return restrictedService(record,site,ready.intent.action,'verify');
  }
  return createProductionHealthProvider({
    async sync(){
      check(site.role==='hub');await service();
      const result=await requestV0Services(site.root).sync({});
      check(!result.code && result.value?.outcomes.every(row=>row.code===0));await service();
    },async inspect(_,q,input){
      const before=await service(),expected=site.role==='hub'?spec.machines.filter(m=>m!==site.machine):[];
      check(q.run===run && q.specSha256===state.specSha256 && input.eligiblePeers.length===expected.length &&
        expected.every(machine=>input.eligiblePeers.includes(machine)));
      await checkLocalHealth(record);
      const peers=expected.map(machine=>{
        const actions=state.targets.find(t=>t.target===machine)?.history.filter(e=>e.intent.step==='health' && e.result?.kind==='success');
        const entry=actions?.[0];check(actions?.length===1 && entry?.result?.kind==='success');
        const bytes=privateBytes(join(site.runDir,run,'evidence',entry.intent.action,'act','claim.json'),1048576);
        check(sha(bytes)===entry.result.digest);
        const row=strictFleetJson(bytes) as {run:string;step:string;revision:number;generation:number;specSha256:string;settingsSha256:string;
          health:{doctor:string;status:string;sync:string}};
        check(row.run===run && row.step==='health' && row.revision===entry.revision && row.generation===spec.generations[machine] &&
          row.specSha256===state.specSha256 && row.settingsSha256===spec.settings[machine]);
        return {...row.health,machine};
      });
      const {job,start}=await service();check(start.pid===before.start.pid && start.birth===before.start.birth);
      return {doctor:'ok',status:'ok',sync:'ok',jobs:[job],peers};
    },
  });
}
