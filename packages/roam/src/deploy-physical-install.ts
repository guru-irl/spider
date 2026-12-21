import {join} from 'node:path';
import {userInfo} from 'node:os';
import {canonicalJson,type Provider,type Request,type Site} from './deploy-wire';
import {readInputs} from './deploy-action';
import {inertNotice} from './deploy-legacy-shim';
import {requireConverted,type MigrationInstall} from './deploy-migration-install';
import {createProductionInstallProvider,parseInstallActionInputs} from './deploy-install';
import {createProductionInstalledVerifier,type InstalledDependencies,type InstalledInputs} from './deploy-installed';
import {installedLaunch,requireInactiveSupervisor} from './deploy-preflight';
import {publicationPins,readSuccessor,successorSource} from './deploy-publication-pins';
import {peerVerifier} from './deploy-publication-peers';
import {supervisorPublication} from './deploy-box-driver';
import {boxPiLauncherState} from './box-pi-launcher';
import {managers} from './deploy-inhibit-managers';
import {sources} from './deploy-ledger-managers';
import {readApplyRoster} from './deploy-ledger-site-evidence';
import {requireMigrationQuiet} from './deploy-roster';
import {requireMigrationRestarters} from './deploy-inhibit';
import {readSiteArtifact} from './deploy-site-fence';
import {sha} from './deploy-site-physical';
import type {RetainedSite} from './deploy-site-record';
import type {TrialWorkerIO} from './deploy-trial-worker';

type Source=ReturnType<typeof successorSource>;
type Binding=Pick<InstalledInputs,'installedRoot'|'cli'|'launcher'|'service'|'shim'|'pointer'|'manifest'|'releaseManifest'|'node'|
  'piVersion'|'workerSha256'|'archiveSha256'|'generation'>;
const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
function check(ok:unknown):asserts ok {if(!ok)throw Error('publication-binding');}
export function checkInstalledBinding(source:Source,input:Binding):boolean{
  const {site,stage,approval,manifest,platforms,facts}=source;
  const pins=publicationPins(site,stage,approval,manifest,platforms,facts,input.piVersion);
  const expected:Binding={...pins.installed,shim:{...pins.installed.shim,sha256:sha(inertNotice(approval.attempt))},
    manifest:stage.manifest,releaseManifest:pins.manifest,node:stage.node,workerSha256:stage.workerSha256,
    archiveSha256:stage.archiveSha256,generation:pins.servicesGeneration};
  return (Object.keys(expected) as (keyof Binding)[]).every(key=>same(expected[key],input[key]));
}

export function physicalInstall(record:RetainedSite,site:Site,cold:TrialWorkerIO['preparation']['cold']):Record<'install'|'verify',Provider>{
  const {run,state,snapshot}=record;
  async function guard(){
    const head=await record.current();requireConverted(head,site.machine);
    check(same(site,record.site) && head.specSha256===state.specSha256 && head.revision===state.revision && !head.progress.ready &&
      !head.events.some(e=>e.kind==='revoke-permits') && Date.now()>=head.spec.cut.window.start && Date.now()<head.spec.cut.window.end);
  }
  async function quiet(at:Parameters<typeof cold>[1]){
    await guard();const proof=await cold(site,at);
    requireMigrationQuiet(proof.census);requireMigrationRestarters(proof.restarters);await guard();return proof.census;
  }
  const verification:InstalledDependencies={
    async verifyLaunchBinding(target,input){
      await guard();return same(site,target) && checkInstalledBinding(successorSource(record),input);
    },async offline(target,q){
      check(same(site,target));const {homes}=await quiet({run,action:q.action,slot:'act'});
      return {homes,censusAt:Date.now()};
    },async native(target,root,input){
      check(same(site,target) && snapshot.detachedPath && checkInstalledBinding(successorSource(record),input));
      return installedLaunch(site,successorSource(record).stage,record.stage,root,input.piVersion,snapshot.detachedPath);
    },
  };
  const migration:MigrationInstall={record,publication:{
    async prior(target,q){
      await guard();const {publication:p}=readInputs(target,q,parseInstallActionInputs);
      const {inputs}=readApplyRoster(state,site);
      check(same(site,target) && same(p.priorTree.from,inputs.stage.from) && same(p.inhibition.prior,inputs.external) &&
        p.priorTree.artifact.sha256===record.install.treeSha256);
      readSiteArtifact(site,p.priorTree,4*1024*1024);
      return {tree:p.priorTree,sha:record.install.treeSha256,path:record.install.packageDir};
    },async inert(target,q){
      await guard();check(same(site,target) && q.run===run);
      const bytes=inertNotice(run);return {bytes,sha256:sha(bytes),successor:readSuccessor(successorSource(record))};
    },async beforePublish(target,artifact,from,journal,route,at){
      const {pause,inputs}=readApplyRoster(state,site);
      check(same(site,target) && same(route,record.managers.route) && same(inputs.external,{artifact,from}) &&
        journal.from.action===pause.action && journal.from.run===run && journal.from.slot==='act' && journal.artifact.name==='journal.json');
      readSiteArtifact(site,journal);await quiet(at);
    },
  }};
  // A worker may be opened for staging or conversion. Do not touch the
  // installed tree or construct a manager until an install action arrives.
  function install(target:Site,q:Request){
    check(same(site,target) && q.target===site.machine && q.run===run && q.step==='install' && snapshot.publication);
    const {publication:p,verification:v}=readInputs(target,q,parseInstallActionInputs);
    const source=successorSource(record),{home,directory}=snapshot.publication,{manager}=sources(site);
    const pins=publicationPins(site,source.stage,source.approval,source.manifest,source.platforms,source.facts,v.piVersion);
    check(home===userInfo().homedir && directory===manager.directory && same(p.before,pins.before) && p.shimSha256===pins.installed.shim.sha256 &&
      same(p.route,record.managers.route) && checkInstalledBinding(source,v));
    if(site.role==='box')return createProductionInstallProvider({verification,migration,box:{managerDirectory:directory,home,guard,
      inactive:requireInactiveSupervisor,...supervisorPublication(record,manager),async launcherState(actual){
        check(home===actual);return boxPiLauncherState(home);
      }}});
    return createProductionInstallProvider({verification,migration,mac:{managerDirectory:directory,cliLink:join(home,'.local/bin/spider'),guard,
      verifyPeer:peerVerifier(record),async unloaded(){
        const backend=managers(manager,null,site.root),job=await backend.read(backend.targets[0]);
        check(job.kind==='launchd' && job.id===snapshot.jobs[0].label && job.sha===p.before.unit && !job.loaded && !job.active && !job.pid);
      }}});
  }
  return {install:{act:(target,q)=>install(target,q).act(site,q),observe:(target,q,n)=>install(target,q).observe(site,q,n)},
    verify:createProductionInstalledVerifier(verification,run).verifyProvider};
}
