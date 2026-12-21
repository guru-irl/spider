import {readinessHomes} from './deploy-ready-homes';
import {requireConverted} from './deploy-migration-install';
import {siteLoaders} from './deploy-site-loaders';
import {stagedBytes} from './deploy-stage';
import {reserveSiteSpace} from './deploy-site-space';
import {readPinnedHealth} from './deploy-sync-process';
import {readLocalRoamIdentity} from './local-identity';
import {checkNativePolicy} from './deploy-native-policy';
import {realpathSync} from 'node:fs';
import {provisionSyncHelper,type InstalledBuild,type SyncGrant} from './deploy-sync-provision';
import {verifiedHelperEntries} from './deploy-sync-helpers';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {captureLegacyShim,inertTemplatePath,verifyInertTemplate} from './deploy-legacy-shim';
import {loaderProofFor} from './deploy-loader-capability';
import {localCheckpoint,readSiteArtifact,reserveObservation} from './deploy-site-fence';
import {checkLedgerInhibition} from './deploy-ledger-restarters';
import {requireMigrationRestarters} from './deploy-inhibit';
import type {Pin} from './fleet-migration';
import {calculateLegacySpace,legacyHooks,type LegacyPorts} from './deploy-ledger-bootstrap';
import {verifyStage,type TrialInspection,type SiteReadiness} from './deploy-preflight';
import {readInputs} from './deploy-action';
import {canonicalJson,artifactPath,strictFleetJson,parseRequest,type Request,type Site} from './deploy-wire';
import {privateBytes} from './fleet-observe';
import {approvedHelper,approvedWrapper,type WrapperGrant} from './deploy-site-wrapper';
import {installedBytes,inspectLegacyInstall,requireSite,sha} from './deploy-site-physical';
import type {RetainedSite} from './deploy-site-record';
import {journalWriterEnrollment,readMigrationRoster} from './deploy-ledger-site-evidence';
import {observeTrialProcesses} from './deploy-processes';
import {observeLedgerWriters,writerIO} from './deploy-ledger-writers';
import {observeRestarters} from './deploy-ledger-managers';
import type {LedgerSources} from './deploy-ledger-managers';
import type {PreStopScope} from './deploy-trial-authority';
import {ledgerPlatform} from './deploy-ledger-descriptors';
import {parseReleaseManifest} from './deploy-release';

export function siteBootstrap(record:RetainedSite,site:Site,source:LedgerSources,basis:PreStopScope):SiteBootstrap{
  const {snapshot,install,approved,stage,manifest,approval,sessions,state}=record;
  const {cut}=approved,run=approved.run;
  const release=parseReleaseManifest(manifest),enrollment=journalWriterEnrollment(record.discovery.roots,record.writers,cut.mode);
  requireSite(release.archiveSha256===approved.archiveSha256 && release.releaseSha256===cut.release && release.schema===15,'release-mismatch');
  const wrapper=()=>approvedWrapper(stage,manifest,approval.manifestSha256);
  const sync=verifiedHelperEntries(cut.helper,approved.machines,manifest,approval.manifestSha256,cut.helperManifestSha256,
    path=>installedBytes(join(stage,path)))[site.machine];
  const syncHelper=join(stage,sync.file);
  const helper=()=>approvedHelper(stage,manifest,approval.manifestSha256);
  function checkSync(){
    checkNativePolicy(snapshot.native,install.legacy?.nativeRoot??install.packageDir,sync.platform,sync.arch,site.machine);
    requireSite(sync.platform===process.platform && sync.arch===process.arch && sync.nodePath===realpathSync(process.execPath) &&
      sync.nodePath===snapshot.staticInspection.node && install.handler.nodeSha256===snapshot.staticInspection.nodeSha256 &&
      sha(installedBytes(syncHelper))===sync.sha256,'sync-helper');
  }
  // The legacy Mac tree moves under the journaled install. Reopening a
  // converted worker must not inspect v15 as a legacy native tree. Every
  // operation that uses v14 still calls installed() and checks the closure.
  const publishing=site.role==='hub' && cut.mode==='apply' && state.targets.find(t=>t.target===site.machine)?.history.some(e=>e.intent.step==='install');
  if(publishing)requireConverted(state,site.machine);else checkSync();
  async function installed(){
    await record.current();checkSync();
    const restoring=state.roots.some(r=>r.intent.step==='restore' && r.intent.target===site.machine);
    const observed=await inspectLegacyInstall(site,install,snapshot,run,restoring?wrapper().sha256:undefined);
    const boot=await localBootId();
    requireSite(boot && sessions.every(s=>s.boot===boot),'boot-mismatch');
    return {boot,observed,publication:'not-started' as const};
  }
  function stageReceipt(){
    const receipt=approved.stages?.[site.machine]?.receipt;
    requireSite(receipt && canonicalJson(receipt)===canonicalJson(record.document('readiness')),'stage-receipt');
    return receipt;
  }
  async function census(){
    const os=ledgerPlatform(process.platform);
    const reader=writerIO(site,async input=>({pins:await enrollment.pins(state,site,input),residents:sessions.flatMap(s=>s.kind==='resident'?
      [{session:s.home.sessionId,machine:site.machine,root:s.cwd,file:s.file}]:[])}),enrollment.roots,basis);
    const sample=await observeLedgerWriters(site,sessions,basis,reader);
    requireSite(sample.unknown===0 && sample.rows.length===sessions.length,'writer-unknown');
    const owners=await Promise.all(sample.rows.map(async row=>{
      const process=row.process;
      requireSite(process.kind==='live' && process.pi && row.home?.owner && row.presence.build && !row.presence.build.dirty,'owner-missing');
      const live=await os.probe(process.pid);
      requireSite(live?.birth===process.birth && live.uid===process.uid && live.boot===sample.boot && live.path===process.executable,'owner-drift');
      const build=row.presence.build;
      return {session:row.home.sessionId,pid:process.pid,birth:process.birth,uid:live.uid,boot:live.boot,
        build:`${build.sha}@${build.builtAt} v${build.version}`,bundle:sha(installedBytes(join(install.packageDir,'dist/extension.js'))),executable:live.executable};
    }));
    return {complete:true,unknown:sample.unknown,owners};
  }
  async function resources(){
    await record.current();
    const safety=snapshot.safetyBytes;
    requireSite(safety!==undefined,'space-unverified');
    const packageBytes=stagedBytes(site,approved.bootstrap[site.machine],approved.workers[site.machine],approved.archiveSha256);
    const loaders=await siteLoaders(record);
    const space=reserveSiteSpace({site,run,stage,former:basis.former,safety,packageBytes,specSha256:state.specSha256,revision:state.revision});
    await record.current();
    return {loaders,...space};
  }
  function capability(){
    requireSite(snapshot.shim?.path===snapshot.loader && snapshot.shim.sha256===snapshot.loaderSha256 &&
      captureLegacyShim(snapshot.loader).sha256===snapshot.loaderSha256,'shim-mismatch');
    requireSite(typeof loaderProofFor(site.machine)?.[cut.mode]==='function','loader-provider-missing');
    return verifyInertTemplate(run,manifest,approval.manifestSha256,installedBytes(join(stage,inertTemplatePath)));
  }
  async function loaderReadiness(){
    const machine=site.machine,target=state.targets.find(t=>t.target===machine);
    requireSite(target,'target-missing');
    const pause=target.history.find(e=>e.intent.step==='pause');
    if(!pause?.result)return {loaderCapability:capability()};
    requireSite(pause.result.kind==='success','pause-unconfirmed');
    const at={run,action:pause.intent.action,slot:'act'};
    const checkpoint=localCheckpoint(site,at,approved.generations[machine]);
    const before=await checkpoint.checkpoint();
    const permit=state.proofs.find(p=>p.kind==='permit' && p.pin.machine===machine && p.pin.ref.from.action===at.action);
    requireSite(permit && permit.pin.ref.from.slot==='act' && permit.pin.ref.artifact.name==='ledger-permit.json','permit-missing');
    const {journal,pauseLoaderExclusion}=strictFleetJson(readSiteArtifact(site,permit.pin.ref)) as {
      journal:Pin['ref'];pauseLoaderExclusion:{inertSha256:string;admissionGeneration:number;restartersSha256:string}};
    const {inputs}=readMigrationRoster(state,site),read=reserveObservation(site,at);
    requireSite(canonicalJson(journal.from)===canonicalJson(at) && before && pauseLoaderExclusion.admissionGeneration===before.generation,'pause-mismatch');
    requireMigrationRestarters(await checkLedgerInhibition(site,inputs.external,journal,source.route,read));
    const verified=privateBytes(artifactPath(site,run,read.action,read.slot,'inhibited.json'),4096);
    const inert=verifyInertTemplate(run,manifest,approval.manifestSha256,installedBytes(join(stage,inertTemplatePath)));
    return {inhibited:sha(verified)===pauseLoaderExclusion.restartersSha256,
      routerHandoff:canonicalJson(before)===canonicalJson(await checkpoint.checkpoint()),
      reloadDrain:pauseLoaderExclusion.inertSha256===inert && captureLegacyShim(snapshot.loader).sha256===inert};
  }
  function stageRequest(){
    const entry=state.targets.find(t=>t.target===site.machine)?.history.find(e=>e.intent.step==='stage');
    requireSite(entry,'stage-missing');
    const q=parseRequest(privateBytes(artifactPath(site,run,entry.intent.action,'act','request.json'),65536));
    requireSite(q.action===entry.intent.action && q.run===run && q.role==='act' && q.target===site.machine && q.nonce===entry.nonce &&
      q.workerSha256===approved.workers[site.machine] && q.specSha256===state.specSha256 && q.inputsSha256===entry.inputsSha256,'stage-mismatch');
    return q;
  }
  const verify=async (_site:Site,q:Request)=>{
    requireSite(canonicalJson(q)===canonicalJson(stageRequest()),'stage-mismatch');
    return verifyStage(site,{...q,role:'observe',nonce:randomUUID()});
  };
  const ports:LegacyPorts={cut,preStop:basis,readInputs,verifyStage:verify,async active(){
    const {observed}=await installed();
    return {revision:observed.build[1].slice('SPIDER_BUILD_COMMIT='.length),build:observed.build.join('\n'),tree:observed.treeSha256,loaders:[snapshot.loader]};
  },async probe(){
    capability();
    const evidence=await resources(),active=await ports.active(site),request=stageRequest(),readiness=stageReceipt();
    const guard=wrapper(),observedHelper=sha(installedBytes(syncHelper));
    const identity={tree:install.treeSha256,marker:snapshot.activeBuild,revision:snapshot.activeBuild.split('SPIDER_BUILD_COMMIT=')[1],bundle:install.bundleSha256,helper:sync.sha256};
    return {...evidence,scope:cut.scope,policy:cut.policy,oldSchema:14,newSchema:release.schema,stageRequest:request,stage:await verify(site,request),readiness,
      wrapper:{approved:guard.sha256,observed:captureLegacyShim(guard.path).sha256},
      build:{machine:site.machine,sessions,approved:{...identity,executable:install.handler.nodeSha256},installed:{...identity,helper:observedHelper,tree:active.tree,revision:active.revision,marker:active.build},census:await census()}};
  }};
  const hooks=legacyHooks(ports);
  const inspect:TrialInspection=async (local,q,inputs)=>{
    requireSite(local.machine===site.machine && q.run===run && inputs.activeCli===snapshot.activeCli && inputs.activeSha256===snapshot.activeSha256 &&
      inputs.loader===snapshot.loader && inputs.loaderSha256===snapshot.loaderSha256 && inputs.policySha256===snapshot.policySha256 && inputs.configSha256===snapshot.configSha256,'inspection-drift');
    await installed();stageReceipt();capability();await census();wrapper();helper();
    await observeRestarters(site,run,source.route,source.manager);
    return [];
  };
  async function readiness():Promise<SiteReadiness>{
    await installed();stageReceipt();
    const evidence=await resources(),budget=calculateLegacySpace(evidence.space);
    const reserved=evidence.reservations.length===budget.length && budget.every(row=>evidence.reservations.some(r=>r.device===row.device && r.bytes===row.bytes && r.verified));
    const sample=await observeTrialProcesses(site,sessions,basis),machine=site.machine;
    const entry=state.targets.find(t=>t.target===machine)?.history.find(e=>e.intent.step==='stage' && e.result?.kind==='success');
    let stageProof:SiteReadiness['stage']=null;
    if(entry?.result?.kind==='success'){
      const data=privateBytes(artifactPath(site,run,entry.intent.action,'act','proof.json'),1048576);
      const proof=strictFleetJson(data) as {run:string;action:string;workerSha256:string;proof:{observedAt:number;expiresAt:number}};
      requireSite(proof.run===run && proof.action===entry.intent.action && proof.workerSha256===approved.workers[machine],'stage-mismatch');
      stageProof={at:proof.proof.observedAt,expiresAt:proof.proof.expiresAt,digest:entry.result.digest};
    }
    const settingsSha256=sha(privateBytes(join(site.agentDir,'settings.json'),4*1024*1024));
    const homes=readinessHomes(record,sample);
    return {machine,specSha256:state.specSha256,workerSha256:approved.workers[machine],settingsSha256,authoritySha256:approved.authoritySha256,
      scopeSha256:cut.scope,at:Date.now(),revision:state.revision,stage:stageProof,homes,busy:sample.busy,compatible:!sample.rosterProblems?.length,
      reserved,...await loaderReadiness()};
  }
  async function provision(){
    const {observed}=await installed();
    const installedBuilds=record.document<InstalledBuild[]>('installedBuilds');
    requireSite(installedBuilds.length===approved.machines.length && installedBuilds.every(row=>
      row.tree===cut.old[row.machine] && record.scope.cohort.some(m=>m.id===row.machine && m.core===row.core) &&
      (row.machine!==site.machine || row.handler===install.handler.entrySha256 && row.tree===observed.treeSha256)),'sync-fleet');
    const grant=provisionSyncHelper({stage,machine:site.machine,cohort:approved.machines,helpers:cut.helper,manifest,
      manifestSha256:approval.manifestSha256,helperManifestSha256:cut.helperManifestSha256,packageDir:install.legacy?.nativeRoot??install.packageDir,
      nodeSha256:install.handler.nodeSha256,native:snapshot.native,installedBuilds});
    await record.current();return grant;
  }
  async function health(){
    const grant=await provision();
    const config=()=>sha(canonicalJson(readLocalRoamIdentity(site.root)));
    requireSite(grant.options.machine===site.machine && config()===snapshot.configSha256,'health-config');
    const status=readPinnedHealth(grant,site.root,approved.hub);
    requireSite(config()===snapshot.configSha256,'health-config');
    await record.current();
    return status;
  }
  return {hooks,inspect,installed,release,readiness,provision,health,async arm(q:Request,grant:Pick<WrapperGrant,'capability'|'journal'|'authorize'>){
    return legacyHooks({...ports,async wrapper(){return {...grant,stage,manifest,manifestSha256:approval.manifestSha256,
      binding:{run,root:site.root,generation:approved.generations[site.machine],wrapper:wrapper().sha256,bundle:join(install.packageDir,'dist/extension.js'),
        sha256:install.bundleSha256,node:install.handler.nodeSha256,...helper(),sessions:sessions.map(s=>({id:s.home.sessionId,file:s.file,cwd:s.cwd}))}};}}).restoreShim(site,q);
  }};
}
export type SiteBootstrap={
  hooks:ReturnType<typeof legacyHooks>;inspect:TrialInspection;release:ReturnType<typeof parseReleaseManifest>;
  installed():Promise<{boot:string;observed:Awaited<ReturnType<typeof inspectLegacyInstall>>;publication:'not-started'}>;
  readiness():Promise<SiteReadiness>;
  provision():Promise<SyncGrant>;
  health():Promise<ReturnType<typeof readPinnedHealth>>;
  arm(q:Request,grant:Pick<WrapperGrant,'capability'|'journal'|'authorize'>):ReturnType<ReturnType<typeof legacyHooks>['restoreShim']>;
};
