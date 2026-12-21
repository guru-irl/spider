import {physicalReady} from './deploy-physical-ready';
import type {OwnerDeployment} from './deploy-compose';
import type {MigrationSpec} from './fleet-migration';
import {readLocalRoamIdentity} from './local-identity';
import {physicalLaunch,type LaunchInventory} from './deploy-launch-system';
import {boundJobSource,type HubJoin} from './deploy-hub-install';
import type {SiteBindings} from './deploy-site-handlers';
import {withTrialWorker} from './deploy-trial-worker';
import {withMigrationStopWorker} from './deploy-job';
import {workerPorts} from './deploy-worker-evidence';
import {requireHub,same} from './deploy-hub-channel';
import {prepareVerbs,type DbVerb,type Phase,type Provider,type Request,type Site,type Verb} from './deploy-wire';

export function checkHubIdentity(root:string,expected?:string):void {
  try{
    const config=readLocalRoamIdentity(root);
    requireHub(config.enabled && config.role==='hub' && config.machineId===config.hubMachineId &&
      (expected===undefined || config.machineId===expected) && config.peers.length===7 &&
      new Set([config.machineId,...config.peers.map(peer=>peer.machineId)]).size===8,'hub-identity-unverified');
  }catch{throw Error('trial-hub-identity-unverified');}
}

const inspections=['preflight','stage','pause','stop'] as const;

/** The owner cannot capture a grant at registration time: the worker's
 * delivered journal revision changes before every physical operation. */
export function physicalJoin(inventory:LaunchInventory):HubJoin {
  requireHub(typeof inventory==='function','launch-inventory-missing');
  const siteBindings:HubJoin['site']=()=>({launch:physicalLaunch(inventory)});
  function registry(owner:OwnerDeployment,spec:MigrationSpec){
    const {run}=spec;
    function member(site:Site){
      const local=owner.sites.get(site.machine);
      requireHub(local && same(local.ctx.site,site) && local.ctx.stage.workerSha256===spec.workers[site.machine],'registry-site');
    }
    async function open(site:Site){
      member(site);
      const bindings:SiteBindings={...siteBindings(site,run),ports:workerPorts};
      const source=boundJobSource(site,run,bindings);
      const local=await source.trial(site,run);
      requireHub(same(local.approved,spec),'registry-cut');
      return local;
    }
    function registration(verb:Verb):Provider {
      async function delegate<T>(site:Site,q:Request,work:(handler:Provider)=>Promise<T>){
        requireHub(q.verb===verb && q.run===run && q.target===site.machine && q.workerSha256===spec.workers[site.machine],'registry-request');
        const grant=await open(site);
        const invoke=(worker:{providers():ReadonlyMap<Verb,Provider>})=>{
          const handler=worker.providers().get(verb);
          requireHub(handler,'registry-provider');return work(handler);
        };
        return inspections.some(step=>step===verb)?withMigrationStopWorker(site,grant,invoke):withTrialWorker(site,grant,invoke);
      }
      return {act:(site,q)=>delegate(site,q,p=>p.act(site,q)),observe:(site,q,nonce)=>delegate(site,q,p=>p.observe(site,q,nonce))};
    }
    return {member,registration};
  }
  return {
    site:siteBindings,
    apply:{async conversion(owner,{spec,record},channel){
      const hub=owner.sites.get(spec.hub)?.ctx.site;
      requireHub(hub?.role==='hub' && spec.cut.mode==='apply' && spec.run===owner.approval.attempt &&
        same((await record.read()).spec,spec),'registry-mismatch');
      const {registration}=registry(owner,spec);
      const verbs=['db:distribute','db:repeat','db:preflight','db:apply','db:export','db:proof','db:committed'] as const;
      const providers=new Map<DbVerb,Provider>(verbs.map(verb=>[verb,registration(verb)]));
      return {providers,ready:physicalReady(hub,record,channel)};
    }},
    async ready(root,operation){
      if(operation!=='trial')throw Error('apply-bindings-missing');
      checkHubIdentity(root);
    },
    async plugin(owner,{spec,record}){
      const {run,cut}=spec;
      requireHub(cut.mode==='trial' && run===owner.approval.attempt && same((await record.read()).spec,spec),'registry-mismatch');
      const {member,registration}=registry(owner,spec);
      const phases=new Map<Phase,Provider>(inspections.map(step=>[step,registration(step)]));
      const providers=new Map<DbVerb,Provider>();
      for(const verb of prepareVerbs)if(verb!=='db:distribute')providers.set(verb,registration(verb));
      return {phases,providers,adapters({ctx:{site}}){member(site);return {ledger:'trial'};}};
    },
  };
}
