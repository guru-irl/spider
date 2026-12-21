import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {captureLegacyShim} from './deploy-legacy-shim';
import {calculateLegacySpace,legacyHooks,type LegacyPorts,type LegacyProbe} from './deploy-ledger-bootstrap';
import {verifyStage,type TrialInspection,type SiteReadiness} from './deploy-preflight';
import {readInputs} from './deploy-action';
import {canonicalJson,artifactPath,strictFleetJson,parseRequest,type Request,type Site} from './deploy-wire';
import {privateBytes} from './fleet-observe';
import {approvedHelper,approvedWrapper,type WrapperGrant} from './deploy-site-wrapper';
import {installedBytes,inspectLegacyInstall,requireSite,sha} from './deploy-site-physical';
import type {RetainedSite} from './deploy-site-record';
import {journalWriterEnrollment} from './deploy-ledger-site-evidence';
import {observeProcesses} from './deploy-processes';
import {observeLedgerWriters,writerIO} from './deploy-ledger-writers';
import {observeRestarters} from './deploy-ledger-managers';
import type {LedgerSources} from './deploy-ledger-managers';
import {discoverEnrolledSources,type Inventory} from './deploy-ledger-sources';
import {ledgerPlatform} from './deploy-ledger-descriptors';
import {parseReleaseManifest} from './deploy-release';

export type ProbeIO={
  /** B01 returns the runtime and entry actually reached, not the launch arguments. */
  reached(nonce:string):Promise<{nonce:string;machine:string;node:string;entry:string;schema:number;helper:string}>;
  inspect(fixture:string,nonce:string):Promise<{nonce:string;exit:number;stdout:Buffer}>;
  exclusion():Promise<Pick<LegacyProbe,'loaders'|'space'|'reservations'>>;
};
type Readiness={fixture:string;sha256:string;inspection:string;candidate:string;newShim:string;newShimSha256:string};
export function siteBootstrap(record:RetainedSite,site:Site,source:LedgerSources,inventory:Inventory,io:ProbeIO):SiteBootstrap{
  const {snapshot,install,approved,stage,manifest,approval,sessions,state}=record;
  const {cut}=approved,run=approved.run;
  const release=parseReleaseManifest(manifest),enrollment=journalWriterEnrollment(record.discovery.roots,record.writers);
  requireSite(release.archiveSha256===approved.archiveSha256 && release.releaseSha256===cut.release && release.schema===15,'release-mismatch');
  const wrapper=()=>approvedWrapper(stage,manifest,approval.manifestSha256);
  const helper=()=>approvedHelper(stage,manifest,approval.manifestSha256);
  async function installed(){
    await record.current();
    const nonce=randomUUID(),reached=await io.reached(nonce);
    requireSite(reached?.nonce===nonce && reached.machine===site.machine && reached.schema===14 && sha(installedBytes(reached.helper))===cut.helper,'v14-handler');
    const observed=inspectLegacyInstall(site,install,snapshot,reached);
    const boot=await localBootId();
    requireSite(boot && sessions.every(s=>s.boot===boot),'boot-mismatch');
    return {boot,observed,publication:'not-started' as const};
  }
  async function inspectReadiness(){
    const pin=record.document<Readiness>('readiness');
    const before=privateBytes(pin.fixture,16*1024*1024);
    const fixture=strictFleetJson(before) as {version:number;parts:{content:{version:number}}[]};
    requireSite(sha(before)===pin.sha256 && fixture.version===1 && fixture.parts?.length && fixture.parts.every(p=>p.content.version===2),'fixture-mismatch');
    const nonce=randomUUID(),reply=await io.inspect(pin.fixture,nonce);
    requireSite(reply?.nonce===nonce && reply.exit===0 && reply.stdout.length<=16*1024*1024 && privateBytes(pin.fixture,16*1024*1024).equals(before),'inspection-missing');
    const result=strictFleetJson(reply.stdout) as {sha256:string;impacts:{machine:string;file:string;status:string}[];verdicts:unknown[]};
    requireSite(result.sha256===pin.inspection && Array.isArray(result.verdicts) && result.impacts.some(row=>row.machine===site.machine && row.file===pin.candidate && row.status==='candidate'),'inspection-mismatch');
    return {fixture:pin.sha256,observedFixture:sha(before),inspection:pin.inspection,observedInspection:result.sha256,format:2 as const};
  }
  async function census(){
    const os=ledgerPlatform(process.platform);
    const reader=writerIO(site,async input=>({pins:await enrollment.pins(state,site,input),residents:sessions.flatMap(s=>s.kind==='resident'?
      [{session:s.home.sessionId,machine:site.machine,root:s.cwd,file:s.file}]:[])}),enrollment.roots);
    const sample=await observeLedgerWriters(site,sessions,inventory,reader);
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
  async function blocked(){
    const evidence=await io.exclusion();
    const {input,automatic,reload}=evidence.loaders.blocked;
    requireSite(input && automatic && reload && captureLegacyShim(snapshot.loader).sha256===snapshot.loaderSha256,'loader-unblocked');
    return evidence;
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
  const ports:LegacyPorts={cut,readInputs,verifyStage:verify,async inventory(){
    const observed=await discoverEnrolledSources(site,record.discovery);
    requireSite(observed.digest===inventory.digest,'inventory-drift');return observed;
  },async active(){
    const {observed}=await installed();
    return {revision:observed.build[1].slice('SPIDER_BUILD_COMMIT='.length),build:observed.build.join('\n'),tree:observed.treeSha256,loaders:[snapshot.loader]};
  },async blocked(){await blocked();return {ok:true};},async probe(){
    const evidence=await blocked(),active=await ports.active(site),request=stageRequest(),readiness=await inspectReadiness();
    const pin=record.document<Readiness>('readiness'),guard=wrapper();helper();
    const identity={tree:install.treeSha256,marker:snapshot.activeBuild,revision:snapshot.activeBuild.split('SPIDER_BUILD_COMMIT=')[1],bundle:install.bundleSha256,helper:cut.helper};
    return {...evidence,scope:cut.scope,policy:cut.policy,oldSchema:14,newSchema:release.schema,stageRequest:request,stage:await verify(site,request),readiness,
      wrapper:{approved:guard.sha256,observed:captureLegacyShim(guard.path).sha256},newShim:{approved:pin.newShimSha256,observed:captureLegacyShim(pin.newShim).sha256},
      build:{machine:site.machine,sessions,approved:{...identity,executable:install.handler.nodeSha256},installed:{...identity,tree:active.tree,revision:active.revision,marker:active.build},census:await census()}};
  }};
  const hooks=legacyHooks(ports);
  const inspect:TrialInspection=async (local,q,inputs)=>{
    requireSite(local.machine===site.machine && q.run===run && inputs.activeCli===snapshot.activeCli && inputs.activeSha256===snapshot.activeSha256 &&
      inputs.loader===snapshot.loader && inputs.loaderSha256===snapshot.loaderSha256 && inputs.policySha256===snapshot.policySha256 && inputs.configSha256===snapshot.configSha256,'inspection-drift');
    await installed();await inspectReadiness();await blocked();await census();wrapper();helper();
    await observeRestarters(site,run,source.route,source.manager);
    return [];
  };
  async function readiness():Promise<SiteReadiness>{
    await installed();await inspectReadiness();
    const evidence=await io.exclusion(),budget=calculateLegacySpace(evidence.space);
    const reserved=evidence.reservations.length===budget.length && budget.every(row=>evidence.reservations.some(r=>r.device===row.device && r.bytes===row.bytes && r.verified));
    const sample=await observeProcesses(site,sessions),machine=site.machine;
    const entry=state.targets.find(t=>t.target===machine)?.history.find(e=>e.intent.step==='stage' && e.result?.kind==='success');
    let stageProof:SiteReadiness['stage']=null;
    if(entry?.result?.kind==='success'){
      const data=privateBytes(artifactPath(site,run,entry.intent.action,'act','proof.json'),1048576);
      const proof=strictFleetJson(data) as {run:string;action:string;workerSha256:string;proof:{observedAt:number;expiresAt:number}};
      requireSite(proof.run===run && proof.action===entry.intent.action && proof.workerSha256===approved.workers[machine],'stage-mismatch');
      stageProof={at:proof.proof.observedAt,expiresAt:proof.proof.expiresAt,digest:entry.result.digest};
    }
    const settingsSha256=sha(privateBytes(join(site.agentDir,'settings.json'),4*1024*1024));
    const homes=sample.rows.map(r=>{const saved=sessions.find(s=>s.home.sessionId===r.home?.sessionId);requireSite(r.home && saved,'home-missing');return {...r.home,role:saved.home.role};});
    return {machine,specSha256:state.specSha256,workerSha256:approved.workers[machine],settingsSha256,authoritySha256:approved.authoritySha256,
      scopeSha256:cut.scope,at:Date.now(),revision:state.revision,stage:stageProof,homes,busy:sample.busy,compatible:!sample.rosterProblems?.length,
      reserved,inhibited:evidence.loaders.blocked.automatic,routerHandoff:evidence.loaders.blocked.input,reloadDrain:evidence.loaders.blocked.reload};
  }
  return {hooks,inspect,installed,release,readiness,async arm(q:Request,grant:Pick<WrapperGrant,'capability'|'journal'|'authorize'>){
    return legacyHooks({...ports,async wrapper(){return {...grant,stage,manifest,manifestSha256:approval.manifestSha256,
      binding:{run,root:site.root,generation:approved.generations[site.machine],wrapper:wrapper().sha256,bundle:join(install.packageDir,'dist/extension.js'),
        sha256:install.bundleSha256,node:install.handler.nodeSha256,...helper(),sessions:sessions.map(s=>({id:s.home.sessionId,file:s.file,cwd:s.cwd}))}};}}).restoreShim(site,q);
  }};
}
export type SiteBootstrap={
  hooks:ReturnType<typeof legacyHooks>;inspect:TrialInspection;release:ReturnType<typeof parseReleaseManifest>;
  installed():Promise<{boot:string;observed:ReturnType<typeof inspectLegacyInstall>;publication:'not-started'}>;
  readiness():Promise<SiteReadiness>;
  arm(q:Request,grant:Pick<WrapperGrant,'capability'|'journal'|'authorize'>):ReturnType<ReturnType<typeof legacyHooks>['restoreShim']>;
};
