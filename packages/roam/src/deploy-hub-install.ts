import {hubCommitted,type Commitment} from './deploy-hub-committed';
import {hubServices,type ServiceBarrier} from './deploy-hub-services';
import {publicationPins} from './deploy-publication-pins';
import {spentApply} from './deploy-apply-decision';
import {workerEvidence,workerPorts} from './deploy-worker-evidence';
import {physicalScan,siteReadback} from './deploy-ledger-observe';
import {retainedSelection,snapshotDocuments,type CurrentDocuments} from './deploy-hub-enrollment';
import {localChildProbe} from './deploy-action';
import {randomUUID,createHash} from 'node:crypto';
import {join} from 'node:path';
import type {DeployPorts} from './deploy-cli';
import type {TrialJobSource} from './deploy-job';
import {applyJobSource,trialJobSource,type SiteBindings} from './deploy-site-handlers';
import {siteAuthority} from './deploy-site-record';
import {validMigrationSpec} from './fleet-migration';
import type {ComposedSite,OwnerDeployment} from './deploy-compose';
import type {TrialOwnerIO,TrialHeader,ComposedTrial} from './deploy-trial-compose';
import type {JournalTrialPorts} from './deploy-ledger-journal-bindings';
import type {SitePins,SiteAdapters} from './deploy-site';
import type {Site,Phase,Provider,TrialPreparationInput} from './deploy-wire';
import {strictFleetJson,canonicalJson,encodeRequest} from './deploy-wire';
import {readRoute} from './deploy-owner';
import {privateBytes} from './fleet-observe';
import {parsePreflightInputs,refreshingPreconditions,type SiteReadiness} from './deploy-preflight';
import {hubChannel,requireHub,same,digest,encode,type EnrollmentReader,type Machine,type HubChannel} from './deploy-hub-channel';
import {hubPreparation} from './deploy-hub-preparation';
import {conversionSeal,physicalDelivery} from './deploy-hub-delivery';
import {applyCensus,containConversion,physicalBindings} from './deploy-hub-bindings';
import type {MigrationJournal} from './fleet-migration';
import type {DeployOperation} from './deploy-approve';

export type HubJoin={
  apply?:{
    pins?(owner:OwnerDeployment,machine:Machine):Promise<Omit<SitePins,'stage'|'priorGeneration'|'preflight'>>;
    conversion(owner:OwnerDeployment,trial:TrialHeader&ComposedTrial,channel:HubChannel):Promise<Omit<import('./deploy-ledger-conversion').ConversionIO,'observe'|'verifyBackupSet'|'verifyRetired'|'sealed'|'contain'|'ready'> & {ready:Omit<import('./deploy-ledger').ReadyPorts,keyof ServiceBarrier|keyof Commitment|'readSite'>}>;
  };
  /** Each new worker process independently opens its enrolled local authority. */
  site(site:Site,run:string):Omit<SiteBindings,'ports'>;
  currentDocuments?:CurrentDocuments;
  plugin(owner:OwnerDeployment,trial:TrialHeader&ComposedTrial):Promise<Omit<JournalTrialPorts,'preparation'|'delivery'> & {
    phases:ReadonlyMap<Phase,Provider>;
    adapters(member:ComposedSite,serviceInputs:import('./deploy-site').SitePorts['serviceInputs']):SiteAdapters;
  }>;
  ready(root:string,operation:DeployOperation):Promise<void>;
};

// Site jobs run in separate processes. Owner-only enrollment does not grant site authority.
export type HubStartup={
  owner(root:string):Required<Pick<DeployPorts,'checkLocal'|'readRelease'|'cacheInputs'|'enrollment'|'checkLaunch'|'launchDeploy'|'bindOwner'|'ownerOperation'|'ownDeploy'>>;
  join?:HubJoin;
};
let joined:HubJoin|undefined, ownerPorts:HubStartup['owner']|undefined;
export function installHubJoin(ports:HubJoin|HubStartup):void {
  requireHub(!joined && !ownerPorts && ports,'join-invalid');
  const join='owner' in ports?ports.join:ports;
  if ('owner' in ports) requireHub(typeof ports.owner==='function','join-invalid');
  if (join) {
    requireHub([join.site,join.plugin,join.ready].every(f=>typeof f==='function') &&
      (join.currentDocuments===undefined || typeof join.currentDocuments==='function'),'join-invalid');
    joined=Object.freeze({...join});
  }
  if ('owner' in ports) ownerPorts=ports.owner;
}
export function installedJobSource(site:Site,run:string):TrialJobSource {
  if (!joined) throw Error('trial-site-bindings-missing');
  return boundJobSource(site,run,{...joined.site(site,run),ports:workerPorts});
}
export function boundJobSource(site:Site,run:string,bindings:SiteBindings):ReturnType<typeof trialJobSource> {
  const log=strictFleetJson(privateBytes(join(site.runDir,run,'site/log.json'),8*1048576)) as {digest:string};
  requireHub(/^[0-9a-f]{64}$/.test(log.digest),'head-invalid');
  const {approved}=siteAuthority(site,run,log.digest);
  requireHub(validMigrationSpec(approved) && approved.run===run,'head-invalid');
  return approved.cut.mode==='apply'?applyJobSource(bindings,log.digest):trialJobSource(bindings,log.digest);
}
export function installedOwner(root:string):DeployPorts {
  const owner=ownerPorts?.(root);
  if (!joined) return {...owner,async prepareOwner(){throw Error('trial-site-bindings-missing');},migrationAvailable:()=>false};
  const ports=joined;
  return {...owner,trial:hubOwner(root,ports),async prepareOwner(operation){
    if (operation==='migration') {
      if (typeof ports.apply?.conversion!=='function' || ports.apply.pins!==undefined && typeof ports.apply.pins!=='function') throw Error('apply-bindings-missing');
    }
    await ports.ready(root,operation);
  }};
}

type InputDocument=JournalTrialPorts['preparation']['inputDocument'];
export function trialInputDocument(other:InputDocument):InputDocument {
  return async(d,machine,verb,sample,refs,scope)=>{
    if (verb==='db:list' || verb==='db:settle') {
      let input:TrialPreparationInput;
      if (verb==='db:list') {
        requireHub(sample===0 && !refs.length,'list-input');input={version:1,verb};
      } else if (sample===0) {
        requireHub(!refs.length,'global-input');input={version:1,verb,scope:'global'};
      } else {
        requireHub(sample===1 && refs.length===1 && refs[0].machine===machine && refs[0].ref.from.run===d.run.spec.run && refs[0].ref.from.slot==='act','stores-input');
        input={version:1,verb,scope:'stores',input:refs[0].ref};
      }
      return input;
    }
    return other(d,machine,verb,sample,refs,scope);
  };
}

export function hubOwner(root:string,ports:HubJoin):TrialOwnerIO {
  let channel:HubChannel|undefined,record:MigrationJournal|undefined,documents:EnrollmentReader|undefined;
  return {
    apply:!!ports.apply,
    retirementFiles:(_machine,pins)=>retainedSelection(root,pins),
    async bindings(owner,header) {
      const {spec,facts}=header,hub=owner.sites.get(spec.hub)?.ctx.site;
      requireHub(hub && hub.root===root && spec.stages && spec.snapshots && facts,'owner-authority');
      documents=snapshotDocuments(root,owner,header,async(site,log)=>{
        const proof=workerEvidence(hub,site,log);
        if(!ports.currentDocuments)return {'journal-evidence':proof};
        const extra=await ports.currentDocuments(site,structuredClone(log));
        requireHub(!Object.hasOwn(extra,'journal-evidence'),'delivery-conflict');
        return {...extra,'journal-evidence':proof};
      });
      const connected=hubChannel(owner,spec,facts,documents);
      channel=connected;
      const identity=digest(encode(spec));
      return {...physicalBindings(connected,spec,hub,async()=>{
        requireHub(record,'journal-missing');return record.read();
      }),applyAdmission:ports.apply?applyCensus(connected,async(state,_event,at)=>{
        if(!owner.apply || state.specSha256!==identity || at<spec.cut.window.start || at>=spec.cut.window.end)return false;
        const retained=await spentApply(root,state.spec);
        return same(retained,owner.retained) && Date.now()<spec.cut.window.end;
      }):undefined,localChildProbe,original:m=>owner.sites.get(m)!,wrap:connected.wrap};
    },
    async pipeline(owner,trial) {
      record=trial.record;
      const {spec,roster,facts}=trial,connected=channel;
      requireHub(connected && documents && facts && spec.stages && owner.retained,'pipeline-missing');
      const plugin=await ports.plugin(owner,trial),local=await readRoute(root,spec.run),log=await connected.log();
      const peerCores=Object.fromEntries(owner.approval.peers.map(p=>[p.uuid,p.core]));
      const pins=new Map<Machine,SitePins>();
      for(const [machine,member] of owner.sites) {
        const {ctx:{site,stage}}=member,f=facts[machine];
        requireHub(f && f.priorGeneration!==undefined && f.priorGeneration+2===spec.generations[machine],'admission-mismatch');
        const enrollment=await documents(site,structuredClone(log)),route=enrollment.approved.managers.route;
        requireHub(route.coreId===member.core && (machine!==spec.hub || same(route,local)),'core-drift');
        const archivePath=member.peer?join(site.root,'roam/deploy/staged',spec.archiveSha256,'package.tgz'):owner.archive;
        const preflight=parsePreflightInputs({archivePath,activeCli:f.activeCli,activeSha256:f.activeSha256,pi:owner.release.pi,
          loader:f.loader,loaderSha256:f.loaderSha256,route,peerCores,policySha256:f.policySha256,configSha256:f.configSha256,
          roster,compatibility:owner.index.compatibility,successor:false});
        // Trial planning returns before the compatible publication branch. Do not invent installation pins.
        const approved:Pick<SitePins,'stage'|'priorGeneration'|'preflight'>={stage,priorGeneration:f.priorGeneration,preflight};
        if (spec.cut.mode==='apply') {
          requireHub(ports.apply,'apply-pins-missing');
          const inputs=ports.apply.pins?await ports.apply.pins(owner,machine):publicationPins(site,stage,owner.approval,
            privateBytes(`${owner.archive}.deploy.json`,4*1048576),privateBytes(`${owner.archive}.deploy.platforms.json`,4*1048576),f,owner.release.pi);
          pins.set(machine,{...inputs,...approved});
        } else pins.set(machine,approved as SitePins);
      }
      const services:Awaited<ReturnType<TrialOwnerIO['pipeline']>>['services']={
        providers:plugin.phases,
        preconditions:refreshingPreconditions(async(run,machine)=>{
          const result=await connected.refresh(machine,{kind:'readiness',nonce:randomUUID()},run.revision);
          requireHub(result.kind==='readiness' && result.pin.ref.artifact.name==='readiness.json','readiness-missing');
          const data=await connected.fresh(result.pin),row=strictFleetJson(data) as SiteReadiness;
          requireHub(canonicalJson(row)===data.toString() && row.specSha256===run.specSha256 && row.machine===machine,'readiness-conflict');
          return row;
        }),
        async settlePause(run,q){
          const state=await trial.record.read(),machine=q.target;
          requireHub(state.specSha256===run.specSha256 && q.specSha256===state.specSha256 && q.step==='pause' &&
            q.run===spec.run && q.role==='act' && state.targets.find(t=>t.target===machine)?.history.at(-1)?.intent.action===q.action,'pause-source');
          const reply=await connected.refresh(machine,{kind:'interrupted-pause',nonce:randomUUID(),action:q.action},state.revision);
          requireHub(reply.kind==='interrupted-pause' && reply.pin.ref.artifact.name==='pause-settlement.json','pause-source');
          const bytes=await connected.fresh(reply.pin),row=strictFleetJson(bytes) as {prepared:string;plan:string;journal:string};
          const {prepared,plan,journal}=row;
          requireHub([prepared,plan,journal].every(value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value)) &&
            bytes.toString()===canonicalJson({version:1,run:spec.run,machine,action:q.action,generation:spec.generations[machine],
              request:createHash('sha256').update(encodeRequest(q)).digest('hex'),prepared,plan,journal}),'pause-settlement');
          await connected.revoked.readMarker(state,machine);
        },
        async checkIn(run,q) {
          const member=owner.sites.get(q.target),jobs=member?.route??member?.ctx.local;
          requireHub(member && jobs,'jobs-missing');
          if (Date.now()>Math.min(q.intentAt+120000,spec.cut.window.end)) return 'unprovable';
          const state=await jobs.readReceipt(member.ctx.site,q,'act');
          if (state.state==='receipt') return 'changed';
          return state.state==='in-flight'?'pending':'unprovable';
        },
        async report(run) {requireHub(run.spec.run===spec.run && run.specSha256===log.specSha256,'report-mismatch');},
      };
      const io=spec.cut.mode==='apply' && ports.apply?await ports.apply.conversion(owner,trial,connected):undefined;
      const hub=owner.sites.get(spec.hub)!.ctx.site;
      const restricted=hubServices(hub,trial.record,connected);
      const conversion=io && {...io,...physicalScan(trial.record,connected),contain:containConversion(()=>trial.record.read(),connected),
        sealed:conversionSeal(hub,connected,()=>trial.record.read()),ready:{...io.ready,...restricted.ready,readSite:siteReadback(trial.record,connected),...hubCommitted(hub,owner.retained.scope,trial.record)}};
      const preparation=hubPreparation(hub,connected,owner.retained.scope,()=>trial.record.read());
      return {services,conversion,plugin:{...plugin,preparation:{...preparation,inputDocument:trialInputDocument(preparation.inputDocument)},
        delivery:physicalDelivery(connected,spec,hub,owner.retained.scope.cohort,()=>trial.record.read())},site(member){
        const approved=pins.get(member.ctx.site.machine);requireHub(approved,'pins-missing');
        const adapters=plugin.adapters(member,restricted.inputs);
        return {pins:approved,adapters:spec.cut.mode==='apply'?{...adapters,serviceInputs:restricted.inputs}:adapters};
      }};
    },
  };
}
