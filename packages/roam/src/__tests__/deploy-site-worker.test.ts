import { piSessionId } from "./deploy-session-fixture";
import {workerPublicationStage} from '../deploy-publication-pins';
import {retainedSite} from '../deploy-site-record';
import {publicationInputs,retainPublication} from '../deploy-publication-inputs';
import {readTerminalLaunch,saveTerminalLaunch} from '../deploy-terminal-record';
import {hubServiceLabel} from '../launchd';
import {writeNativeFixture} from './deploy-native-fixture';
import {nativeClosureRelPaths} from '../deploy-v14-native-closure';
import {type SyncHelpers} from '../deploy-sync-helpers';
import {observeApprovedRoots} from "../deploy-site-producers";
import * as descriptors from '../deploy-ledger-descriptors';
import {sitePreparation} from '../deploy-site-preparation';
import {requireColdBeforeBackup} from '../deploy-site';
import {noChangeHandler} from '../deploy-site-no-change';
import * as siteEvidence from '../deploy-ledger-site-evidence';
import {openSqliteRaw} from '@spider/db-core';
import {listSettlementStores,discoverSources,retiredInventoryFromProof} from '../deploy-ledger-sources';
import {writerDocument} from '../deploy-writer-enrollment';
import * as authority from '../deploy-trial-authority';
import {withTrialRecord} from '../deploy-ledger-grant';
import {join} from 'node:path';
import {existsSync,readdirSync,chmodSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,writeFileSync,readFileSync,symlinkSync,unlinkSync} from 'node:fs';
import {expect,it,onTestFinished,vi} from 'vitest';
import {localBootId,claimIdLock} from '@spider/herdr/sessions/id-lock';
import {createSessionLeases} from '@spider/herdr/sessions/lease';
import {createProcessPresence} from '@spider/herdr/sessions/presence';
import {readLaunchHandoff,removeLaunchHandoff} from '@spider/herdr/sessions/launch-handoff';
import type {PiSpawnRequest} from '@spider/herdr/sessions/launcher';
import type {Session} from '../deploy-wire';
import type {ProcessSnapshot} from '../deploy-processes';
import {type RestartPorts} from '../deploy-supervisor';
import {driveTrial,type TrialOwnerIO} from '../deploy-trial-compose';
import {fixtureBuild} from './deploy-fakes';
import {trialJournal} from './deploy-ledger-journal-fixture';
import {actionId,artifactPath,canonicalJson,encodeReceipt,encodeRequest,type Site,type Request} from '../deploy-wire';
import {changedTrialSites,replayMigration,type MigrationSpec,type MigrationPorts,type Pin} from '../fleet-migration';
import {presenceBuild,workerPins} from '../fleet-record';
import {inertTemplatePath,inertNotice,captureLegacyShim,saveLegacyFence,installLegacyFence} from '../deploy-legacy-shim';
import {setAdmission,readAdmission,bindLaunch,takeLaunchFile,readBoundLaunch,readCompletedLaunch} from '../deploy-admission';
import {savePause} from '../maintenance-cli';
import {physicalTrialGrant,type SiteBindings} from '../deploy-site-handlers';
import * as siteHandlers from '../deploy-site-handlers';
import {boundJobSource} from '../deploy-hub-install';
import * as diagnostic from '../diagnostic-snapshot';
import {productionWriterExclusion} from '../deploy-ledger-production';
import {journalWriterEnrollment} from '../deploy-ledger-site-evidence';
import {stoppedCensus} from '../deploy-recovery-census';
import {restoreTrial,type RestorePorts} from '../deploy-ledger-trial';
import {recordPauseHold} from '../deploy-pause-hold';
import * as managerRecovery from '../deploy-site-manager-recovery';
import type {Driver} from '../deploy-migration';
import {localCheckpoint,reserveObservation} from '../deploy-site-fence';
import {withTrialWorker} from '../deploy-trial-worker';
import * as migrationWorker from '../deploy-trial-worker';
import * as deployJob from '../deploy-job';
import {sha} from '../deploy-site-physical';
import {readInputs} from '../deploy-action';
import {sessionDigest} from '../deploy-preflight';
import type {TrialRequest} from '../deploy-wire';
import type {Inventory} from '../deploy-ledger-sources';
import * as writerSources from '../deploy-ledger-writers';
import type {StrictSnapshot} from '../deploy-ledger-writers';
import type {SnapshotFacts} from '../deploy-snapshot';

const transport=vi.hoisted(()=>({owner:{} as unknown,snapshots:{} as unknown,scope:{} as unknown,stages:{} as NonNullable<MigrationSpec['stages']>}));
vi.mock('../deploy-approve',async original=>({...await original<typeof import('../deploy-approve')>(),retainedRunCut:()=>({scope:transport.scope})}));
vi.mock('../deploy-hub-stage',()=>({stageSite:async (_root:string,_owner:unknown,m:string)=>({ref:transport.stages[m]}),
  checkedSiteStage:async (_root:string,_owner:unknown,m:string)=>({ref:transport.stages[m],generation:2})}));
vi.mock('../deploy-compose',async original=>({...await original<typeof import('../deploy-compose')>(),openDeployment:async()=>transport.owner}));
vi.mock('../deploy-route',async original=>({...await original<typeof import('../deploy-route')>(),snapshotInputs:async()=>transport.snapshots}));
vi.mock('../deploy-stage',async original=>({...await original<typeof import('../deploy-stage')>(),verifyLocalStage:async()=>({ok:true})}));
const fake=vi.hoisted(()=>({v14:false,snapshot:null as unknown as SnapshotFacts,inventory:null as unknown as Inventory,scan:null as unknown as StrictSnapshot,boot:'',blocked:false,jobs:[] as SnapshotFacts['jobs'],missingRestarters:false,crash:false,lock:true,birth:'prior',proc:'',scans:0,
  processOverride:null as null|((site:Site,rows:readonly import('../deploy-wire').Session[])=>Promise<import('../deploy-processes').ProcessSnapshot>),managerRestore:null as null|((jobs:SnapshotFacts['jobs'])=>void),actualLock:false,
  fixedBoot:null as string|null,fixedBirth:null as string|null}));
vi.mock('../../../subagents/src/process-identity',async original=>{const actual=await original<typeof import('../../../subagents/src/process-identity')>();return {...actual,
  processStartTime:(pid:number)=>fake.fixedBirth??actual.processStartTime(pid)};});
vi.mock('@spider/herdr/jobs/handoff',async original=>{const actual=await original<typeof import('@spider/herdr/jobs/handoff')>();return {...actual,
  processStartIdentity:(pid:number)=>fake.fixedBirth??actual.processStartIdentity(pid)};});
vi.mock('../deploy-processes',async original=>({...await original<typeof import('../deploy-processes')>(),observeProcesses:async(site:Site,rows:readonly import('../deploy-wire').Session[])=>
  fake.processOverride?fake.processOverride(site,rows):(await original<typeof import('../deploy-processes')>()).observeProcesses(site,rows)}));
vi.mock('@spider/herdr/sessions/id-lock',async original=>{const actual=await original<typeof import('@spider/herdr/sessions/id-lock')>();return {...actual,
  localBootId:async(...args:Parameters<typeof actual.localBootId>)=>fake.fixedBoot??actual.localBootId(...args),
  inspectIdLock:async(...args:Parameters<typeof actual.inspectIdLock>)=>fake.actualLock?actual.inspectIdLock(...args):fake.lock?{identity:{pid:42,startIdentity:'prior'},bootId:fake.boot,pendingOperationId:null,pendingFile:null,pendingCoreId:null}:null};});
vi.mock('../deploy-snapshot',()=>({readSiteSnapshot:()=>fake.snapshot,snapshotBirth:()=>fake.birth,
  withSnapshots:(spec:MigrationSpec,snapshots:MigrationSpec['snapshots'])=>({...spec,snapshots})}));
vi.mock('../store-holders',async original=>{
  const os=await original<typeof import('../store-holders')>();
  return {...os,productionHolders:(paths:readonly string[])=>{
    fake.scans++;
    if(!fake.proc)throw Error('fixture proc missing');
    return os.productionHolders(paths,{platform:'linux',procRoot:fake.proc});
  }};
});
vi.mock('../deploy-ledger-sources',async original=>({...await original<typeof import('../deploy-ledger-sources')>(),discoverEnrolledSources:async()=>{throw Error('inventory-before-stop');}}));
vi.mock('../deploy-ledger-writers',async original=>({...await original<typeof import('../deploy-ledger-writers')>(),formerWritersIndependent:async (site:Site)=>({machine:site.machine,stores:[],state:[],transcripts:[]}),observeLedgerWriters:async(site:Site,rows:readonly Session[])=>fake.actualLock && fake.processOverride?
  {...fake.scan,...await fake.processOverride(site,rows),unknown:fake.scan.unknown}:fake.scan}));
vi.mock('../deploy-manager-transition',()=>({managerTransition:()=>({restore:async(start:()=>Promise<void>)=>start(),
  verifyRestored(pid:number,birth:string){if(pid!==902 || birth!=='new-service')throw Error('manager-transition');}})}));
vi.mock('../deploy-ledger-restarters',async original=>({...await original<typeof import('../deploy-ledger-restarters')>(),async checkLedgerInhibition(...args:Parameters<typeof import('../deploy-ledger-restarters').checkLedgerInhibition>){
  const [site,prior,,,at]=args;
  if(fake.missingRestarters)return undefined;
  if(!fake.blocked)writeFileSync(artifactPath(site,at.run,at.action,at.slot,'inhibited.json'),
    canonicalJson({version:1,run:at.run,generation:2,prior:prior.artifact.sha256,core:fixtureCore,keepOffSha256:hash([])}),{mode:0o600,flag:'wx'});
  return {strictness:'migration',ok:!fake.blocked};
}}));
vi.mock('../maintenance-jobs',async original=>({...await original<typeof import('../maintenance-jobs')>(),createDeployManagerPorts:(site:Site)=>({uid:process.getuid!(),platform:site.role==='hub'?'darwin':'linux'}),createManagerJobs:()=>({
  observeJobs:async()=>fake.jobs,restoreJobs:async(_root:string,jobs:SnapshotFacts['jobs'])=>{fake.managerRestore?.(jobs);return {ok:true};}})}));
vi.mock('../deploy-ledger-managers',async original=>({...await original<typeof import('../deploy-ledger-managers')>(),observeRestarters:async(_site:Site,_run:string,_route:unknown,_manager:unknown,terminals?:unknown)=>({inventory:{entries:[],unknown:terminals && fake.blocked?['unknown']:[],boot:fake.boot,core:fixtureCore}})}));
vi.mock('../fleet-observe',async original=>{
  const actual=await original<typeof import('../fleet-observe')>();
  return {...actual,publishEvidence(file:string,data:Buffer){
    if(fake.crash && file.endsWith('/no-change.json'))throw Error('interrupted');
    actual.publishEvidence(file,data);
  }};
});
vi.mock('../deploy-site-bootstrap',async original=>{
  const actual=await original<typeof import('../deploy-site-bootstrap')>();
  return {...actual,siteBootstrap(...args:Parameters<typeof actual.siteBootstrap>){
    const [record]=args;
    return {...actual.siteBootstrap(...args),async health(){return {machine:record.site.machine,connected:record.site.role==='hub'?
      record.approved.machines.filter(m=>m!==record.site.machine):[],backlog:0};}};
  }};
});
vi.mock('../deploy-site-physical',async original=>({...await original<typeof import('../deploy-site-physical')>(),inspectLegacyInstall:(_site:Site,pin:{treeSha256:string})=>({build:fixtureBuild,treeSha256:pin.treeSha256,...(fake.v14?{legacyTree:{treeSha256:pin.treeSha256,build:presenceBuild(fixtureBuild)}}:{})})}));
const id=(i:number)=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
const encoded=(v:unknown)=>Buffer.from(canonicalJson(v));
const hash=(v:unknown)=>sha(encoded(v));
const fixtureCore={id:'core',socket:'/socket',epoch:{pid:17,birth:'linux:22',startedAt:10022}};
const all=Array.from({length:8},(_,n)=>id(n+1)),hub=all[0],machine=all[7],run=id(20);
const map=<T>(fn:(m:string,i:number)=>T)=>Object.fromEntries(all.map((m,i)=>[m,fn(m,i)]));
const d=sha('release'),route={socket:'/socket',coreId:'core'};
const die=async():Promise<never>=>{throw Error('unexpected effect');};
async function fixture(phase:'paused'|'settle'|'restore'|'busy'|'unpublished'|'failed'|'early'|'paused-owner'|'stopped'|'sync-failed'|'partial'='paused',mode:'trial'|'apply'='trial',target=machine,disposable=false){
  const machine=target;
  const root=mkdtempSync(join(realpathSync(process.env.SPIDER_GLOBAL_ROOT!), 'site-'));
  onTestFinished(()=>{fake.v14=false;fake.processOverride=null;fake.managerRestore=null;fake.actualLock=false;fake.fixedBoot=null;fake.fixedBirth=null;rmSync(root,{recursive:true,force:true});});
  if(phase==='partial'){fake.fixedBoot=id(900);fake.fixedBirth='launcher-birth';}
  const site:Site={root,runDir:join(root,'roam/deploy/runs'),agentDir:root,machine,role:machine===hub?'hub':'box'};
  const directory=join(site.runDir,run),retained=join(directory,'site'),loader=join(root,'extensions','shim.ts');
  mkdirSync(join(root,'extensions'),{mode:0o700});
  const write=(path:string,value:unknown)=>{mkdirSync(join(path,'..'),{recursive:true,mode:0o700});writeFileSync(path,Buffer.isBuffer(value)?value:encoded(value),{mode:0o600});};
  write(join(root,'roam/config.json'),{});write(join(root,'settings.json'),{});write(loader,Buffer.from('original'));
  const boot=await localBootId();if(!boot)throw Error('boot');fake.boot=boot;fake.blocked=false;fake.missingRestarters=false;fake.jobs=[];fake.crash=false;fake.birth='prior';fake.lock=true;
  fake.scan={boot,uid:1,jobs:[],busy:[],details:[],auxiliaries:[],holders:[],unknown:0,absent:[],rows:[],brokers:[],coverage:d};
  fake.inventory={sources:{machine,globalRoot:root},digest:d,stores:[],state:[],replyBytes:1} as unknown as Inventory;
  const stageDir=join(root,'roam/deploy/staged',d,'package');
  const entries=['dist/roam/legacy-binding.mjs','scripts/release/legacy-wrapper.mjs'].map(path=>{
    write(join(stageDir,path),Buffer.from(path));return {path,size:path.length,sha256:sha(path),exec:false};
  });
  const template=readFileSync(inertTemplatePath);
  write(join(stageDir,inertTemplatePath),template);
  entries.push({path:inertTemplatePath,size:template.length,sha256:sha(template),exec:false});
  const targetRow={platform:process.platform as 'linux'|'darwin',arch:process.arch as 'x64'|'arm64',nodePath:realpathSync(process.execPath),nativeFrom:'policy' as const};
  const local={...targetRow,sha256:sha('helper')},helperFile='v14-sync.mjs';
  const helpers:SyncHelpers=map(()=>local);
  const index=Buffer.from(canonicalJson({v:2,source:{revision:'1'.repeat(40),treeSha256:d},js:{file:helperFile,sha256:local.sha256,size:6},helpers:[targetRow]}));
  write(join(stageDir,'v14-helpers.json'),index);
  entries.push({path:'v14-helpers.json',size:index.length,sha256:sha(index),exec:false});
  entries.push({path:helperFile,size:6,sha256:local.sha256,exec:false});entries.sort((a,b)=>a.path<b.path?-1:1);
  const manifest=canonicalJson({version:1,schema:15,archiveSha256:d,releaseSha256:d,readyAt:1000,pi:'1.2.3',lockSha256:d,entries,build:fixtureBuild.join('\n')});
  const platforms=canonicalJson({version:1,archiveSha256:d,manifestSha256:sha(manifest)})+"\n";
  const approval={version:1,attempt:run,archiveSha256:d,manifestSha256:sha(manifest),platformsSha256:sha(platforms),hub,controller:piSessionId(99),peers:all.slice(1).map(uuid=>({uuid,core:'core'}))};
  const workers=map(m=>sha(m)),settings=map(()=>hash({})),window={start:1000,end:Number.MAX_SAFE_INTEGER};
  const retire=disposable?{[machine]:{expectSha256:d,protectSha256:d,disposablePrefixes:[join(root,'trees')],
    counts:{absent:0,stub:0,legacy:0,staleBinding:0,orphanBinding:0,disposable:1,tables:{projects:1},
      content:{stores:0,openTodos:0,todos:0,decisions:0,runs:0,sessions:0}}}}:undefined;
  const scope={...(retire?{retire}:{}),cohort:all.map(id=>({id,core:'core'})),limits:map(()=>({partBytes:1024,planBytes:1024})),old:workers,release:d,policy:d,helper:helpers,helperManifestSha256:sha(index),window};
  const cut={id:'ledger-v15' as const,mode,attempt:run,approval:hash(approval),scope:hash(scope),release:d,old:workers,policy:d,helper:scope.helper,helperManifestSha256:scope.helperManifestSha256,window,environment:'isolated' as const};
  const unchanged=phase==='busy'||phase==='unpublished';
  const sessions=phase==='partial'?([99,44,45] as const).map((n,i)=>({home:{machine,sessionId:piSessionId(n),owner:{pid:4001+i,birth:`prior-${i}`},epoch:null,
    role:n===99?'controller' as const:'ordinary' as const,build:presenceBuild(fixtureBuild)},kind:'resident' as const,launcher:'herdr-pane' as const,
    uid:process.getuid!(),createdAt:i+1,boot,core:'core',terminal:`t${i+1}`,placement:{space:'space',tab:'tab'},cwd:root,file:join(root,`session-${n}.jsonl`),provider:'test',model:'test',thinking:'low' as const})):
    unchanged||phase==='paused-owner'||phase==='stopped'?[{home:{machine,sessionId:piSessionId(45),owner:{pid:42,birth:'prior'},epoch:1,role:'ordinary' as const,build:'old'},
    kind:'managed' as const,launcher:'herdr-pane' as const,uid:1,createdAt:1,boot,core:'core',terminal:'t2',cwd:root,file:join(root,'session.jsonl'),provider:'test',model:'test',thinking:'low' as const}]:[];
  const priorJobs=phase==='partial'?[{label:'agent.service',mode:'supervisor' as const,node:'/node',path:'/agent',active:true as const,pid:901,birth:'old-service',definitionSha256:d},
    {label:'idle.service',mode:'supervisor' as const,node:'/node',path:'/idle',active:false as const,pid:null,birth:null,definitionSha256:d}]:[];
  if(phase==='partial')fake.jobs=priorJobs.map(job=>({...job,active:false,pid:null,birth:null}));
  const transcripts=new Map(sessions.map(s=>{
    const data=Buffer.from([{type:'session',version:3,id:s.home.sessionId,cwd:root},{type:'model_change',id:'a',parentId:null,provider:s.provider,modelId:s.model},
      {type:'thinking_level_change',id:'b',parentId:'a',thinkingLevel:s.thinking}].map(row=>canonicalJson({...row,timestamp:'2026-01-01T00:00:00.000Z'})).join('\n')+'\n');
    if(phase==='partial')write(s.file,data);
    return [s.home.sessionId,data] as const;
  }));
  const spec:MigrationSpec={version:3,retirement:1,schema:15,hub,run,machines:all,readyAt:1000,build:fixtureBuild,archiveSha256:d,releaseSha256:d,authoritySha256:cut.approval,
    scopeSha256:cut.scope,runtime:'node',rosterSha256:hash(map(()=>d)),drainBudgetMs:120000,settings,homes:phase==='partial'?sessions.map(s=>s.home):[{machine:hub,sessionId:piSessionId(99),owner:{pid:1,birth:'a'},epoch:1,role:'controller',build:'old'},...sessions.map(s=>s.home)],
    ...workerPins(run,workers),generations:map(()=>2),cut,cutPin:{attempt:run,sha256:d,bytes:42},
    stages:map((_,i)=>({from:{run,action:'stage' as const,slot:`observe-${String(i+1).repeat(32)}`},artifact:{name:'stage.json',bytes:1,sha256:d},receipt:{name:'receipt.json',bytes:1,sha256:d}})),
    snapshots:map((_,i)=>({from:{run,action:'snapshot' as const,slot:`observe-${String(i).repeat(32)}`},artifact:{name:'snapshot.json',bytes:1,sha256:d}}))};
  const inputsByHash=new Map<string,Buffer>();
  const ports:MigrationPorts={actionId:(parent,machine,verb,inputSha256,ordinal)=>hash({parent,machine,verb,inputSha256,ordinal}),verify:()=>true,beforeIntent:async()=>false,
    confirmedRevocations:()=>all,retirement:{scope:()=>scope,read:(_spec,_target,ref)=>{const data=inputsByHash.get(ref.artifact.sha256);if(!data)throw Error('unexpected input');return data;}}};
  const scenario=trialJournal(spec,ports),{log}=scenario;
  if(phase==='paused'||phase==='partial'||phase==='paused-owner'||unchanged) scenario.pause();else scenario.stop();
  const replay=()=>replayMigration(log,spec,ports,directory);
  const [,stage,pause]=replay().targets.find(t=>t.target===machine)!.history;
  const from={run,action:pause.intent.action,slot:'act'},legacyAction=actionId(pause.intent.action,machine,'pause',hash(spec),0);
  const put=(action:string,name:string,value:unknown,slot='act')=>{
    write(join(directory,action,slot,name),value);
    return {from:{run,action,slot},artifact:{name,sha256:hash(value),bytes:encoded(value).length}};
  };
  const save=(name:string,value:unknown)=>put(stage.intent.action,name,value);
  const owners=phase==='partial'?sessions.map((s,i)=>({session:s.home.sessionId,terminalPid:5001+i,terminalBirth:`terminal-${i}`,executable:'/fixture/pi',leaf:'b',
    bytes:transcripts.get(s.home.sessionId)!.length,sha256:sha(transcripts.get(s.home.sessionId)!)})):sessions.map(s=>({session:s.home.sessionId,terminalPid:55,terminalBirth:'pane',executable:'/node',leaf:'leaf',bytes:1,sha256:d}));
  const writers=save('writers-123456789abcdef0.json',{version:1,strictness:'migration',unknown:0,boot,sessions:owners,brokers:[]});
  const external=save('external.json',{inventory:{entries:[],boot,core:fixtureCore}});
  const roster=save('roster.json',{sessions,strictness:'migration',jobs:priorJobs,writers:writers.artifact,external:external.artifact,busy:[],turns:[]});
  const original=captureLegacyShim(loader),{bytes:_,...shim}=original;
  const proof=save('legacy-capability.json',{version:1,run,machine,cut:hash(cut),inventory:null,shim,wrapper:entries.find(e=>e.path==='scripts/release/legacy-wrapper.mjs')!.sha256,readiness:d,stage:external.artifact,
    release:{schema:15,archiveSha256:d,releaseSha256:d,readyAt:1000,pi:'1.2.3',lockSha256:d,build:fixtureBuild.join('\n')}});
  const inputs={roster,writers,external,proof,stage:save('proof.json',{}),pauseAction:from.action};
  const intent=log.journal[pause.revision-1].event;if(intent.kind!=='intent')throw Error('pause');intent.inputsSha256=hash(inputs);
  put(from.action,'inputs.json',inputs,'inputs');put(legacyAction,'inputs.json',{capability:proof},'inputs');
  mkdirSync(join(directory,legacyAction,'act'),{mode:0o700});mkdirSync(join(directory,from.action,'act'),{mode:0o700});
  const origin={...from,action:legacyAction},saved=saveLegacyFence(site,origin,original);
  if(!unchanged)await installLegacyFence(site,origin,saved,async()=>{});
  const checkpoint=unchanged?{startedAt:Date.now(),generation:0,boot}:await localCheckpoint(site,from,2).close();
  const fence={...checkpoint,startedAt:checkpoint.startedAt-3000};
  write(join(directory,from.action,'act/site-fence.json'),{...fence,machine,run,action:from.action});
  const journal=put(from.action,'journal.json',{version:1,source:from,prior:external,generation:2});
  put(from.action,'site-inhibition.json',journal);
  put(from.action,'inhibit.json',{version:1,run,generation:2,prior:external.artifact.sha256});
  const first={owners:[],at:fence.startedAt,coverage:d,brokers:[],children:[]};
  const authority={rosterSha256:sessionDigest(sessions),formerWritersSha256:hash({machine,stores:[],state:[],transcripts:[]}),snapshot:spec.snapshots![machine]};
  const binding=hash({run,machine,spec:hash(spec),worker:workers[machine],inputs,authority,route,shimAction:legacyAction,children:[]});
  const pauseLoaderExclusion={admissionGeneration:fence.generation,inertSha256:sha(inertNotice(run)),
    restartersSha256:hash({version:1,run,generation:2,prior:external.artifact.sha256,core:fixtureCore,keepOffSha256:hash([])})};
  const permit={machine,ref:put(from.action,'ledger-permit.json',{kind:'permit',pauseLoaderExclusion,strictness:'migration',fence,first,second:{...first,at:first.at+2000},journal,shim:{from:origin,artifact:saved},binding})};
  for(const row of log.journal){const e=row.event;if((e.kind==='permit'||e.kind==='proof' && e.role==='permit') && e.pin.machine===machine)e.pin=permit;}
  const helper=join(stageDir,helperFile);write(helper,Buffer.from('helper'));
  const documents:Record<string,unknown>={manifest,approval,scope,sessions,managers:{route,uid:process.getuid!(),platform:site.role==='hub'?'darwin':'linux',units:[{id:site.role==='hub'?hubServiceLabel(root,'v0'):'spider-roam-supervisor-v0.service',unitFileState:'disabled',active:false}]},roots:{rootIdentities:observeApprovedRoots([root]),roots:[root],formerWriters:[],state:[],transcriptRoots:disposable?[]:[root]},
    installed:{treeSha256:workers[machine],packageDir:root,bundleSha256:d,handler:{nodeSha256:d}}};
  Object.assign(documents,{readiness:spec.stages![machine].receipt,staticInspection:{version:'1.2.3',node:local.nodePath,nodeSha256:d},shim:{...shim,mode:'active'}});
  fake.snapshot={...structuredClone(documents),native:writeNativeFixture(root,nativeClosureRelPaths(local.platform,local.arch)),writers:{formerWritersSha256:authority.formerWritersSha256,pins:[]},managerInventory:documents.managers,rootIdentities:observeApprovedRoots([root]),roots:{roots:[root],formerWriters:[],state:[],transcriptRoots:disposable?[]:[root]},deployPolicySha256:scope.policy,activeBuild:fixtureBuild.join('\n'),activeCli:'/cli',activeSha256:d,loader,loaderSha256:shim.sha256,homes:sessions.map(s=>s.home),rosterSha256:sessionDigest(sessions),settingsSha256:settings[machine],policySha256:d,configSha256:d,jobs:priorJobs} as unknown as SnapshotFacts;
  if(phase==='partial'){
    const pi=join(root,'pi');write(pi,Buffer.from('fixture pi'));chmodSync(pi,0o700);
    for(const [index,row] of sessions.slice(0,2).entries()){
      const action=actionId(run,machine,'stop',hash(spec),3+index),session=row.home.sessionId;
      const effect={action,target:machine,step:'stop' as const,session};
      scenario.add({kind:'intent',...effect,inputsSha256:d});
      const nonce=log.journal.at(-1)!.nonce!;
      const transcript=transcripts.get(session)!;
      const live={...row.home.owner!,pi:true,parent:4,env:{}};
      const captured=await readTerminalLaunch(site,{socket:'/socket',coreId:row.core},
        {...row.home.owner!,boot,session,address:row.terminal,created_ms:row.createdAt,file:row.file,cwd:row.cwd},{
          process:async()=>live,holder:async()=>({instance:'holder',pid:4,birth:'holder-birth'}),
          get:async()=>({keep:index===0,pid:live.pid,address:row.terminal,created_ms:row.createdAt,state:'live',holder:'holder',cwd:row.cwd,
            labels:{'herdr.space':'space','herdr.tab':'tab'},argv:[pi,'--session',row.file]})});
      const launchSha256=saveTerminalLaunch(site,run,captured,captured.sha256);
      const census=put(action,`census-${String(index+1).repeat(16)}.json`,{version:1,strictness:'migration',unknown:0,unknownSessions:[],unknownWriters:[],
        homes:[{...row.home,owner:null}],turns:[{session,owner:row.home.owner,state:'stopped',boot}],busy:[],details:[],auxiliaries:[],holders:[],tiedBrokers:[],
        final:[{session,leaf:'b',bytes:transcript.length,sha256:sha(transcript),launchSha256}],writers:{name:'writers.json',sha256:d,bytes:2}});
      const digest=hash({action,session});
      scenario.add({kind:'success',...effect,digest});
      write(join(directory,action,'act','receipt.json'),encodeReceipt({version:1,run,action,role:'act',nonce,machine,boot,workerSha256:workers[machine],
        outcome:'success',effectSha256:digest,artifacts:[census.artifact]}));
    }
    scenario.add({kind:'revoke-permits'});
    for(const m of all){
      if(m===machine)scenario.add({kind:'begin',step:'restore',target:m,action:ports.actionId(run,m,'restore',hash(spec),5)});
      else scenario.begin('restore',m);
    }
    await savePause(root,{jobs:priorJobs,phase:'fenced',record:{version:1,run,machine,releaseSha256:d,rosterSha256:d,authoritySha256:cut.approval,loadersSha256:shim.sha256,
      inhibitionSha256:external.artifact.sha256,observedAt:fence.startedAt,expiresAt:fence.startedAt+120000,action:pause.nonce,preflight:'proof.json'}},null);
  }else if(unchanged){
    const result=log.journal[pause.revision];
    if(result.event.kind!=='success')throw Error('pause');
    const effect={action:from.action,target:machine,step:'pause' as const};
    result.event=phase==='busy'?{...effect,kind:'failed',reason:'busy'}:{...effect,kind:'unpublished'};
    log.journal.length=log.revision=pause.revision+1;
    fake.jobs=[{label:'supervisor',mode:'supervisor',node:'/node',path:'/path',active:true,pid:10,birth:'prior',definitionSha256:d},
      {label:'idle',mode:'supervisor-v0',node:'/node',path:'',active:false,pid:null,birth:null,definitionSha256:d}];
    Object.assign(fake.snapshot,{priorGeneration:0,jobs:fake.jobs.map(job=>job.active?{...job}:{...job,path:'/definition-path'})});
  }else if(phase!=='paused'){
    const parent=phase==='paused-owner'?'':scenario.begin('prepare');
    const lists=new Map<string,unknown>();
    function prepare(m:string,verb:'db:settle'|'db:list'|'catalog:retire',sample=0){
      const value=verb==='catalog:retire'?{version:1,verb,mode:'skip'}:verb==='db:list'?{version:1,verb}:
        sample===0?{version:1,verb,scope:'global'}:{version:1,verb,scope:'stores',input:lists.get(m)};
      const input={machine:m,ref:{from:{run,action:hash([m,verb,sample]),slot:'inputs'},artifact:{name:'inputs.json',bytes:encoded(value).length,sha256:hash(value)}}};
      inputsByHash.set(hash(value),encoded(value));
      const replica=m===hub?directory:join(directory,'replicas',m,run);
      write(join(replica,input.ref.from.action,'inputs','inputs.json'),value);
      scenario.add({kind:'inputs',parent,verb,pin:input});
      scenario.child(parent,m,verb,sample);
      const reserve=log.journal.at(-3)!.event,result=log.journal.at(-1)!.event;
      if(reserve.kind!=='reserve'||result.kind!=='result'||!result.pin)throw Error('child');
      reserve.input=input;reserve.inputsSha256=hash(value);
      result.pin.ref.artifact.name=verb==='catalog:retire'?'retirement.json':verb==='db:list'?'store-list.json':'settlement.json';
      if(verb==='db:list'){
        if(m===machine)result.pin.ref=put(result.action,'store-list.json',{version:1,machine,root,stores:[join(root,'private.db')],absent:[]});
        lists.set(m,result.pin.ref);
      }
    }
    if(phase==='settle') {prepare(machine,'db:settle');log.journal.pop();log.revision--;}
    else {
      if(phase==='failed'||phase==='early'||phase==='paused-owner'||phase==='stopped'){
        if(phase==='failed'){
          prepare(machine,'db:settle');
          const row=log.journal.at(-1)!;
          if(row.event.kind!=='result')throw Error('missing child');
          row.event={kind:'result',action:row.event.action,outcome:'failed',pin:null,observation:null};
        }
      }else{
        for(const m of all)prepare(m,'db:settle');
        for(const m of all)prepare(m,'db:list');
        for(const m of all)prepare(m,'db:settle',1);
        for(const m of all)prepare(m,'catalog:retire');
      for(const verb of ['db:inventory','db:backup-a'] as const)for(const m of all)scenario.child(parent,m,verb);
      scenario.child(parent,hub,'pin:backup-a');const syncAction=scenario.child(parent,hub,'db:sync');
      if(phase==='sync-failed'){
        const row=log.journal.at(-1)!;if(row.event.kind!=='result')throw Error('missing sync');
        row.event={kind:'result',action:row.event.action,outcome:'failed',pin:null,observation:null};
      }else{
      for(const sample of [0,1])for(const m of all)scenario.child(parent,m,'db:streams',sample);
      const sync=replay().children.find(c=>c.action===syncAction)!.result!.pin!;
      const source={machine:hub,ref:put(syncAction,'delivery.json',{sync},`observe-${'9'.repeat(32)}`)};
      scenario.add({kind:'observation',parent,source:sync,pin:source});
      if(machine!==hub){
        const pin={machine,ref:put(hash('transfer'),'delivery.json',{sync},'in')};
        scenario.add({kind:'transfer',parent,source,pin});
      }
      for(const m of all)scenario.child(parent,m,'db:inventory',1);
      for(const m of all)scenario.child(parent,m,'db:backup-b');
      scenario.child(parent,hub,'pin:backup-b');for(const m of all)scenario.child(parent,m,'db:collect');
      const plan=scenario.proof('plan',hub,scenario.child(parent,hub,'db:plan'));
      scenario.add({kind:'finish',action:parent,pin:plan});
      }
      }
      scenario.add({kind:'revoke-permits'});
      for(const m of all)scenario.begin('restore',m);
      await savePause(root,{jobs:[],phase:'fenced',record:{version:1,run,machine,releaseSha256:d,rosterSha256:d,authoritySha256:cut.approval,loadersSha256:shim.sha256,
        inhibitionSha256:external.artifact.sha256,observedAt:fence.startedAt,expiresAt:fence.startedAt+120000,action:pause.nonce,preflight:'proof.json'}},null);
    }
  }
  if(mode==='apply'){
    const attempt=id(78),context={controller:approval.controller},priorScope={...scope,window:{start:0,end:999}};
    documents.platforms=platforms;
    documents.apply={operation:'migration',marker:{version:2,attempt:run,archiveSha256:d,releaseSha256:cut.release,operation:'migration',
      approvalSha256:cut.approval,cutSha256:hash({version:1,approval,scope,context,cut}),cohortSha256:hash(scope.cohort),aliasesSha256:d,enrollmentSha256:d},
      migration:{mode,scopeSha256:cut.scope,environment:cut.environment,window,contextSha256:hash(context)},
      trial:{context,archive:d,scope:priorScope,cut:{...cut,attempt,mode:'trial',approval:hash({...approval,attempt}),scope:hash(priorScope),window:priorScope.window},
        receipt:{from:{run:attempt,action:d,slot:'act'},artifact:{name:'trial.json',sha256:d,bytes:1}}}};
  }
  const approved={spec,documents};write(join(retained,'approved.json'),approved);
  const doc=writerDocument({machine,specSha256:hash(spec),revision:log.revision,snapshot:authority.snapshot,rosterSha256:authority.rosterSha256,writers:fake.snapshot.writers});
  const sync=replay().children.find(child=>child.verb==='db:sync');
  const evidence={machine,logSha256:hash(log),sync:sync?.result?.outcome==='success'?{action:sync.action,closure:d}:null};
  const body={approvedSha256:hash(approved),seq:0,prev:null,log,documents:{'writer-authority':doc,'journal-evidence':evidence}};
  const head=hash(body);write(join(retained,'log.json'),{...body,digest:head});
  const bindings={apply:()=>new Map(),ports:()=>ports,
    launch:{restart:{},exited:die},barrier:die,
    preparation:()=>({preparation:{readInputs,planIO:{},readInventory:async()=>fake.inventory,backupPorts:{},settlement:{get deps(){throw Error('outside holder decision');}}},pins:{}})} as unknown as SiteBindings;
  const q=(verb:TrialRequest['verb']):TrialRequest=>({run,action:d,slot:'act',verb,inputsSha256:d});
  const handlers=boundJobSource(site,run,bindings).handlers;
  return {site,head,bindings,handlers,q,permit,from,replay,loader,directory,retained,documents,scope,scenario,approval,spec,write,ports};
}

it('rejects a stop order that omits a local quiesce owner',async()=>{
  const {site,head,ports}=await fixture('paused-owner');
  const probe={session:piSessionId(45),command:{path:'/fixture/idle',argv:[],sha256:d},timeoutMs:5000,deferMs:1,maxDefers:0};
  Object.assign(fake.snapshot,{quiesce:[probe]});
  await expect(retainedSite(site,run,{expectedHead:head,ports})).rejects.toThrow('trial-snapshot-quiesce');
});

it('driveTrial reopens the completed eight-site record after a lost report, without launching anything',async()=>{
  const {scenario,spec,site,scope,approval,directory,write}=await fixture('restore');
  const {log}=scenario;
  for(const row of [...log.journal]){
    const e=row.event;
    if(e.kind==='begin' && e.step==='restore')scenario.add({kind:'finish',action:e.action,pin:scenario.proof('restored',e.target,e.action)});
  }
  scenario.add({kind:'close',outcome:'trial-complete'});
  for(const row of log.journal)if(row.event.kind==='proof')row.event.expiresAt=row.at+120000;
  const sites=new Map(all.map(m=>{
    const manifest={from:spec.bootstrap[m],artifact:{name:'tree.json',sha256:spec.workers[m],bytes:1}};
    const stage={manifest,workerSha256:spec.workers[m],archiveSha256:d,node:{path:'/node',sha256:d}};
    mkdirSync(join(directory,manifest.from.action),{mode:0o700});write(join(directory,`snapshot-${m}.json`),{});
    return [m,{ctx:{site:{...site,machine:m,role:m===hub?'hub':'box'},stage,verify:async()=>({ok:true}),local:m===hub?{}:null},route:m===hub?null:{},peer:m===hub?null:{}}];
  }));
  write(join(directory,'spec.json'),spec);write(join(directory,'fleet.json'),log);write(join(directory,'cut-pin.json'),{pin:spec.cutPin});
  transport.scope=scope;transport.stages=spec.stages!;
  transport.owner={sites,platforms:new Map(all.map(m=>[m,'linux-x64'])),approval,retained:{cut:spec.cut,scope},pins:workerPins(run,spec.workers),
    release:{schema:15,archiveSha256:d,releaseSha256:d,readyAt:1000,build:fixtureBuild.join('\n')}};
  transport.snapshots={facts:map(m=>({homes:spec.homes.filter(h=>h.machine===m),rosterSha256:d,settingsSha256:spec.settings[m]})),snapshots:spec.snapshots};
  const providers=new Map(['preflight','stage','pause','stop','catalog:retire','db:settle','db:list','db:inventory','db:backup-a','db:sync','db:streams','db:backup-b','db:collect','db:plan'].map(k=>[k,{act:die,observe:die}]));
  const reports:string[]=[];
  const io={generations:async()=>spec.generations,stageEvidence:die,retirementFiles:die,
    bindings:async()=>({verify:()=>true,confirmedRevocations:()=>all,stopProof:die,target:die,check:die,cold:die,observe:die,plan:die}),
    pipeline:async()=>({services:{providers,report:async(r:{outcome:string})=>{reports.push(r.outcome);if(reports.length===1)throw Error('lost report');}},
      plugin:{providers,preparation:{},legacy:{preflight:die,fence:die,restoreShim:die}},site:(member:{ctx:{stage:unknown}})=>({pins:{stage:member.ctx.stage,priorGeneration:0},adapters:{}})})} as unknown as TrialOwnerIO;
  const drive=()=>driveTrial(site.root,run,directory,io);
  await expect(drive()).rejects.toThrow('lost report');await drive();
  expect(reports).toEqual(['trial-complete','trial-complete']);
  expect(readFileSync(join(directory,'fleet.json'))).toEqual(encoded(log));
  await expect(driveTrial(site.root,run,directory+'-other',io)).rejects.toThrow('trial-composition-unavailable');
});
it('constructs an apply physical fence and samples the original closed roster',async()=>{
  const {site,head,bindings,from}=await fixture('paused','apply');
  const open=(siteHandlers as unknown as {physicalApplyGrant?:typeof physicalTrialGrant}).physicalApplyGrant;
  expect(open,'apply physical grant').toBeTypeOf('function');
  const bound=await open!(site,run,head,bindings);
  expect(bound.record.state.spec.cut.mode).toBe('apply');
  const proof=await bound.grant.io.preparation.cold(bound.site,reserveObservation(bound.site,from));
  expect(proof.census).toMatchObject({strictness:'migration',valid:true,unknown:0,homes:[]});
  expect(proof.restarters).toMatchObject({strictness:'migration',ok:true});
});

it('accepts apply delivery only for the matching pinned stage and snapshot',async()=>{
  const {site,spec,retained}=await fixture('paused','apply');
  const approved=readFileSync(join(retained,'approved.json'),'utf8'),log=readFileSync(join(retained,'log.json'),'utf8');
  const {seq,prev,digest:head}=JSON.parse(log);
  const input={approved,log,head:{seq,prev,digest:head}};
  const prior={ref:spec.snapshots![site.machine],snapshot:{stageReceiptSha256:spec.stages![site.machine].receipt.sha256,
    approvalSha256:spec.cut.approval,policySha256:spec.cut.policy,cutSha256:spec.cutPin.sha256,
    stage:{archiveSha256:spec.archiveSha256},workerSha256:spec.workers[site.machine]},
    facts:{settingsSha256:spec.settings[site.machine],priorGeneration:0}};
  const check=(deployJob as unknown as {approvedDelivery?:(site:Site,run:string,delivery:typeof input,saved:typeof prior)=>void}).approvedDelivery;
  expect(check,'delivery verifier').toBeTypeOf('function');
  expect(()=>check!(site,run,input,prior)).not.toThrow();
  expect(()=>check!(site,run,input,{...prior,snapshot:{...prior.snapshot,workerSha256:'0'.repeat(64)}})).toThrow();
});

it('routes retained apply jobs to the apply worker without weakening trial selection',async()=>{
  const {site,head,bindings,permit,q}=await fixture('paused','apply');
  const source=boundJobSource(site,run,bindings);
  expect((await source.trial(site,run)).approved.cut.mode).toBe('apply');
  expect(await source.handlers.refresh(site,q('refresh'),{head,kind:'permit',pin:permit})).toEqual({kind:'permit',pin:permit});
  expect(await source.handlers.roster(site,q('roster'),{head})).toEqual({sessions:[]});
});

it('refuses a containment operation on a paused but unlatched site',async()=>{
  const {site,head,bindings,q}=await fixture('paused','apply');
  const before=await readAdmission(site.root),source=boundJobSource(site,run,bindings);
  await expect(source.handlers.contain(site,q('contain'),{head,root:d,nonce:id(77)})).rejects.toThrow('migration-install-latch');
  expect(await readAdmission(site.root)).toEqual(before);
});

it('selects the apply stop registry at the deploy-job boundary',async()=>{
  const {site,head,bindings}=await fixture('paused','apply');
  const bound=await (siteHandlers as unknown as {physicalApplyGrant:typeof physicalTrialGrant}).physicalApplyGrant(site,run,head,bindings);
  const select=(deployJob as unknown as {withMigrationStopWorker?:typeof withTrialWorker}).withMigrationStopWorker;
  expect(select,'migration job selector').toBeTypeOf('function');
  await select!(bound.site,bound.grant,async worker=>{
    expect([...worker.providers().keys()].sort()).toEqual(['pause','preflight','stage','stop']);
  });
});

it('binds apply pause and stop jobs to the retained worker and refreshes the saved permit',async()=>{
  const {site,head,bindings,permit}=await fixture('paused','apply');
  const open=(siteHandlers as unknown as {physicalApplyGrant?:typeof physicalTrialGrant}).physicalApplyGrant!;
  const bound=await open(site,run,head,bindings);
  const withApply=(migrationWorker as unknown as {withApplyStopWorker?:typeof withTrialWorker}).withApplyStopWorker;
  expect(withApply,'apply stop worker').toBeTypeOf('function');
  await withApply!(bound.site,bound.grant,async worker=>{
    expect([...worker.providers().keys()].sort()).toEqual(['pause','preflight','stage','stop']);
    expect(await worker.refresh(permit)).toEqual(permit);
  });
});

it('requires the fixed apply cold fence before and after the supplemental check',async()=>{
  const {site,head,bindings,from}=await fixture('paused','apply');
  const open=(siteHandlers as unknown as {physicalApplyGrant?:typeof physicalTrialGrant}).physicalApplyGrant!;
  const bound=await open(site,run,head,bindings), io=bound.grant.io;
  const enrollment=journalWriterEnrollment(io.roots,io.authority,'apply');
  const fence={...io.fence,enrollment},at=reserveObservation(bound.site,from);
  let calls=0;
  const proof=await requireColdBeforeBackup(bound.record.state,bound.site,io.sources.route,fence,at,async(target,slot)=>{
    calls++;return io.preparation.cold(target,slot);
  });
  expect(calls).toBe(1);expect(proof.census).toMatchObject({strictness:'migration',unknown:0,valid:true});
  fake.scan.unknown=1;
  await expect(requireColdBeforeBackup(bound.record.state,bound.site,io.sources.route,fence,reserveObservation(bound.site,from),async()=>proof)).rejects.toThrow();
});

it('opens the apply roster only from its verified journal and stage artifacts',async()=>{
  const {site,replay}=await fixture('paused','apply');
  const read=(siteEvidence as unknown as {readApplyRoster?:(state:ReturnType<typeof replay>,site:Site)=>ReturnType<typeof siteEvidence.readTrialRoster>}).readApplyRoster;
  expect(read,'apply roster provider').toBeTypeOf('function');
  expect(read!(replay(),site).roster.sessions).toEqual([]);
});

it('confirms an unchanged apply pause against the retained apply head',async()=>{
  const {site,from,head,bindings}=await fixture('busy','apply');
  const confirm=(noChangeHandler as unknown as (ports:SiteBindings['ports'],mode:'apply')=>ReturnType<typeof noChangeHandler>)(bindings.ports,'apply');
  const proof=await confirm(site,run,{head,action:from.action});
  expect(proof.ref.artifact.name).toBe('no-change.json');
  expect(proof.ref.from).toEqual({run,action:from.action,slot:'act'});
});

it.each(['busy','unpublished'] as const)('confirms an unchanged %s pause without writing a revocation',async phase=>{
  const {site,handlers,from,head,q}=await fixture(phase);
  const check=()=>handlers.confirmNoChange(site,run,{head,action:from.action});
  const marker=artifactPath(site,run,from.action,'act','no-change.json');
  fake.birth='reused';await expect(check()).rejects.toThrow('trial-no-change-owner');fake.birth='prior';
  fake.lock=false;await expect(check()).rejects.toThrow('trial-no-change-owner');fake.lock=true;
  fake.crash=true;await expect(check()).rejects.toThrow('interrupted');expect(()=>readFileSync(marker)).toThrow();fake.crash=false;
  const first=await check();expect(await check()).toEqual(first);
  fake.jobs=fake.jobs.map(job=>job.active?job:{...job,definitionSha256:'f'.repeat(64)});
  await expect(check()).rejects.toThrow('trial-no-change-services');
  fake.jobs=fake.jobs.map(job=>job.active?job:{...job,definitionSha256:d});
  expect(await handlers.revoke(site,q('revoke'),{head,unchanged:from.action})).toEqual({revoked:true});
  expect(JSON.parse(readFileSync(marker,'utf8'))).toMatchObject({run,action:from.action,generation:0,machine});
  expect(()=>readFileSync(artifactPath(site,run,from.action,'act','stop-revoked.json'))).toThrow();
  fake.jobs=[];await expect(check()).rejects.toThrow('trial-no-change-services');
  fake.jobs=fake.snapshot.jobs;await setAdmission(site.root,run,'closed');
  await expect(check()).rejects.toThrow('trial-no-change-admission');
});
it('refuses a missing independent writer source instead of discovering stores',async()=>{
  const {site,bindings,head}=await fixture('paused');
  const missing=vi.spyOn(writerSources,'formerWritersIndependent').mockRejectedValueOnce(Error('trial-former-writers-unavailable'));
  onTestFinished(()=>missing.mockRestore());
  await expect(physicalTrialGrant(site,run,head,bindings)).rejects.toThrow('trial-former-writers-unavailable');
});
it('binds each preparation grant to its replayed scope and exact list producer',async()=>{
  const {site,head,bindings,replay,scenario,spec,ports}=await fixture('restore');
  const {record}=await physicalTrialGrant(site,run,head,bindings);
  const children=replay().children.filter(c=>c.target===machine);
  const fixed=[join(site.root,'spider.db'),join(site.root,'roam/journal.db')].sort();
  for(const path of fixed)writeFileSync(path,'fixture',{mode:0o600});
  writeFileSync(join(site.root,'roam/machine.json'),canonicalJson({machineId:machine}),{mode:0o600});
  writeFileSync(join(site.root,'roam/config.json'),canonicalJson({role:'box',machineId:machine,hubMachineId:hub,coreUnit:'fixture.service'}));
  const open=vi.spyOn(diagnostic,'openDiagnosticSnapshot').mockImplementation(()=>{throw Error('catalog-open');});
  onTestFinished(()=>open.mockRestore());
  function grant(verb:string,sample=0){
    const c=children.find(row=>row.verb===verb && row.sample===sample)!;
    const state=replayMigration({...scenario.log,revision:c.revision,journal:scenario.log.journal.slice(0,c.revision)},spec,ports);
    const request:Request={version:1,role:'act',step:c.step,verb:c.verb,run,action:c.action,parent:c.parent,target:machine,
      nonce:c.nonce,revision:c.revision,ordinal:c.ordinal,intentAt:c.intentAt,workerSha256:c.worker,specSha256:state.specSha256,
      inputsSha256:c.inputsSha256,input:{name:'spec.json',sha256:state.specSha256,bytes:encoded(spec).length}};
    return withTrialRecord(state,()=>authority.preparationGrant(record,state,request));
  }
  expect(grant('db:settle')).toEqual({kind:'global',paths:fixed});
  expect(grant('db:list')).toEqual({kind:'list',roots:record.discovery.roots,globalRoot:site.root});
  const ref=children.find(c=>c.verb==='db:list')!.result!.pin!.ref;
  const list={ref,paths:[join(site.root,'private.db')]};
  expect(grant('db:settle',1)).toEqual({kind:'stores',...list});
  expect(grant('catalog:retire')).toEqual({kind:'retire',...list,retirement:{mode:'skip'}});
  expect(grant('db:inventory')).toEqual({kind:'inventory',...list});
  writeFileSync(artifactPath(site,run,ref.from.action,ref.from.slot,ref.artifact.name),'{}');
  expect(()=>grant('db:settle',1)).toThrow();
  expect(open).not.toHaveBeenCalled();
});
it('rejects immutable enrollment changes even under the right log head',async()=>{
  const {site,bindings,head}=await fixture('paused');
  fake.snapshot={...fake.snapshot,roots:{...fake.snapshot.roots,roots:['/substitute']}};
  await expect(physicalTrialGrant(site,run,head,bindings)).rejects.toThrow('trial-snapshot-documents');
});
it('refuses enrollment delivered through the mutable log instead of approved.json',async()=>{
  const {site,bindings,retained,write}=await fixture();
  const approved=JSON.parse(readFileSync(join(retained,'approved.json'),'utf8'));
  const {log}=JSON.parse(readFileSync(join(retained,'log.json'),'utf8'));
  const roots=approved.documents.roots;delete approved.documents.roots;
  const body={approvedSha256:hash(approved),seq:0,prev:null,log,documents:{roots}},head=hash(body);
  write(join(retained,'approved.json'),approved);write(join(retained,'log.json'),{...body,digest:head});
  await expect(physicalTrialGrant(site,run,head,bindings)).rejects.toThrow('trial-head-conflict');
});

it('requires the first backup and the hub delivery producer before backup B',async()=>{
  const {replay,site}=await fixture('restore'),state=replay();
  const c=state.children.find(row=>row.target===machine && row.verb==='db:backup-b')!;
  const prior=state.children.find(row=>row.target===machine && row.verb==='db:backup-a')!.result!.pin!;
  const sync=state.children.find(row=>row.parent===c.parent && row.verb==='db:sync')!;
  const {source,pin}=state.transfers.find(t=>t.parent===c.parent && t.source.ref.artifact.name==='delivery.json')!;
  const bound=state;
  expect(()=>authority.requireDeliveryInputs(bound,site,c.parent,pin.ref,prior.ref)).not.toThrow();
  expect(()=>authority.requireDeliveryInputs(bound,site,c.parent,pin.ref,{...prior.ref,from:source.ref.from})).toThrow('trial-backup-origin');
  expect(()=>authority.requireDeliveryInputs(bound,site,c.parent,source.ref,prior.ref)).toThrow('trial-delivery-origin');
  expect(()=>authority.requireDeliveryInputs({...bound,children:bound.children.filter(child=>child!==sync)},site,c.parent,pin.ref)).toThrow('trial-delivery-origin');
  expect(()=>authority.requireDeliveryInputs({...bound,transfers:[]},site,c.parent,pin.ref)).toThrow('trial-delivery-origin');
});

it('refuses the wrong deployment policy even when the move policy matches',async()=>{
  const {site,head,bindings}=await fixture();
  Object.assign(fake.snapshot,{deployPolicySha256:hash('changed')});
  await expect(physicalTrialGrant(site,run,head,bindings)).rejects.toThrow('trial-snapshot-policy');
});

it('authenticates the retirement skip, claim and independent observation at first inventory',async()=>{
  const {site,head,bindings,scenario,spec,ports,write,directory}=await fixture('restore');
  const {record}=await physicalTrialGrant(site,run,head,bindings);
  const c=record.state.children.find(row=>row.target===machine && row.verb==='db:inventory')!;
  const completed=record.state.children.find(row=>row.target===machine && row.verb==='catalog:retire')!;
  const request=(row:typeof c):Request=>({version:1,role:'act',step:row.step,verb:row.verb,run,action:row.action,parent:row.parent,target:machine,
    nonce:row.nonce,revision:row.revision,ordinal:row.ordinal,intentAt:row.intentAt,workerSha256:row.worker,specSha256:record.state.specSha256,
    inputsSha256:row.inputsSha256,input:{name:'spec.json',sha256:record.state.specSha256,bytes:encoded(spec).length}});
  const q=request(completed),action=q.action,act=join(directory,action,'act');
  const result=scenario.log.journal[completed.revision].event;
  if(result.kind!=='result'||!result.pin||!result.observation||!completed.document)throw Error('retirement');
  const skip={version:1,verb:'catalog:retire',mode:'skip'},output={version:1,run,action,inputsSha256:q.inputsSha256,mode:'skip'};
  write(join(directory,completed.document.ref.from.action,'inputs/inputs.json'),skip);
  write(join(act,'request.json'),q);write(join(act,'retirement.json'),output);
  result.pin.ref.artifact={name:'retirement.json',sha256:hash(output),bytes:encoded(output).length};
  const facts={run,parent:q.parent,step:q.step,verb:q.verb,revision:q.revision,ordinal:q.ordinal,inputsSha256:q.inputsSha256,outputSha256:hash(output)};
  const claim=join(act,'claim.json');write(claim,Buffer.from(canonicalJson({...facts,specSha256:q.specSha256})+'\n'));
  const nonce=id(123),slot=`observe-${nonce.replaceAll('-','')}`,observed={request:{...q,role:'observe',nonce},boot:'fixture',facts};
  write(join(directory,action,slot,'observation.json'),observed);
  result.observation={from:{run,action,slot},artifact:{name:'observation.json',sha256:hash(observed),bytes:encoded(observed).length}};
  const state=replayMigration({...scenario.log,revision:c.revision,journal:scenario.log.journal.slice(0,c.revision)},spec,ports);
  const bound=sitePreparation({...record,state,current:async()=>state},die);
  const inventory=()=>withTrialRecord(state,async()=>retiredInventoryFromProof(site,await bound.retirementProof(site,request(c))));
  await expect(inventory()).resolves.toBeUndefined();
  write(claim,Buffer.from('changed'));
  await expect(inventory()).rejects.toThrow('inventory-incomplete');
});

it.each(['db:backup-a','db:backup-b'] as const)('requires the matching inventory and stopped writer coverage at %s',async verb=>{
  const {site,head,bindings,scenario,spec,ports,write,directory}=await fixture('restore');
  const {record}=await physicalTrialGrant(site,run,head,bindings);
  const {children}=record.state,child=children.find(c=>c.target===machine && c.verb===verb)!;
  const stores=[join(site.root,'spider.db')],paths=[join(site.root,'roam/journal.db')];
  function publish(name:string,producer:string,sample:number,value:unknown){
    const row=children.find(c=>c.target===machine && c.verb===producer && c.sample===sample)!;
    const result=scenario.log.journal[row.revision].event;
    if(result.kind!=='result'||!result.pin)throw Error('producer');
    write(join(directory,row.action,'act',name),value);
    result.pin.ref.artifact={name,sha256:hash(value),bytes:encoded(value).length};return result.pin.ref;
  }
  publish('settlement.json','db:settle',0,{formerWriters:{machine,stores,state:paths,transcripts:[]}});
  const sample=verb==='db:backup-a'?0:1;
  const body={sources:{version:1,machine,globalRoot:site.root,projects:[],repos:[],additional:[],transcriptRoots:[site.root]},stores,state:paths,replyBytes:1};
  const pin=publish('inventory.json','db:inventory',sample,{...body,digest:hash(body)});
  function read(ref:Pin['ref']){
    const state=replayMigration({...scenario.log,revision:child.revision,journal:scenario.log.journal.slice(0,child.revision)},spec,ports);
    return withTrialRecord(state,()=>sitePreparation({...record,state,current:async()=>state},die).readInventory(site,ref));
  }
  await expect(read(pin)).resolves.toMatchObject({stores});
  await expect(read({...pin,from:{...pin.from,action:d}})).rejects.toThrow('trial-inventory-origin');
  const more={...body,stores:[...stores,join(site.root,'other.db')]};
  const added=publish('inventory.json','db:inventory',sample,{...more,digest:hash(more)});
  await expect(read(added)).rejects.toThrow('trial-uncovered-store');
  const listed={...body,stores:[...stores,join(site.root,'private.db')]};
  await expect(read(publish('inventory.json','db:inventory',sample,{...listed,digest:hash(listed)}))).resolves.toMatchObject({stores:listed.stores});
});

it('opens the retained grant without opening the catalog before the list child',async()=>{
  const open=vi.spyOn(diagnostic,'openDiagnosticSnapshot').mockImplementation(()=>{throw Error('catalog-before-list');});
  try {
    const {site,bindings}=await fixture('settle');
    const source=boundJobSource(site,run,bindings);
    const grant=await source.trial(site,run);
    expect(grant.approved.run).toBe(run);
    await withTrialWorker(site,grant,async worker=>{
      const providers=worker.providers();
      for(const verb of ['db:list','db:settle','catalog:retire','db:inventory'] as const){
        expect(providers.has(verb)).toBe(true);
      }
    });
    expect(open).not.toHaveBeenCalled();
  } finally {open.mockRestore();}
});
it('refreshes the empty-site permit, refuses a stale head, and persists revocation across a lost reply',async()=>{
  const {handlers,site,q,head,permit,from}=await fixture();
  const refresh=()=>handlers.refresh(site,q('refresh'),{head,kind:'permit',pin:permit});
  expect(await handlers.roster(site,q('roster'),{head})).toEqual({sessions:[]});
  await expect(handlers.roster(site,q('roster'),{head:d})).rejects.toThrow('trial-head-mismatch');
  expect(await refresh()).toEqual({kind:'permit',pin:permit});
  fake.blocked=true;await expect(refresh()).rejects.toThrow();fake.blocked=false;
  fake.scan.unknown=1;await expect(refresh()).rejects.toThrow();fake.scan.unknown=0;
  const marker=artifactPath(site,run,from.action,'act','stop-revoked.json');
  const former=vi.spyOn(writerSources,'formerWritersIndependent').mockRejectedValueOnce(Error('former-missing'));
  onTestFinished(()=>former.mockRestore());
  await expect(handlers.revoke(site,q('revoke'),{head})).rejects.toThrow('former-missing');
  expect(()=>readFileSync(marker)).toThrow();
  expect(await handlers.revoke(site,q('revoke'),{head})).toEqual({revoked:true});
  const bytes=readFileSync(marker);
  await handlers.revoke(site,q('revoke'),{head});expect(readFileSync(marker)).toEqual(bytes);
  await expect(refresh()).rejects.toThrow('trial-permits-revoked');
  writeFileSync(marker,'{}');await expect(handlers.revoke(site,q('revoke'),{head})).rejects.toThrow();
});
it('publishes the first cold census in the requested slot and holds on stale writers or restarters',async()=>{
  const {handlers,site,q,head,from}=await fixture();
  const cold=(n:number)=>handlers.refresh(site,q('refresh'),{head,kind:'cold',action:from.action,nonce:id(n)});
  const slot=(n:number)=>`observe-${id(n).replaceAll('-','')}`;
  for(const n of [81,82]){
    const result=await cold(n);if(result.kind!=='cold')throw Error('expected cold read');
    const read=(name:string)=>readFileSync(artifactPath(site,run,from.action,slot(n),name));
    const sample=JSON.parse(read('cold-read.json').toString());
    expect(sample).toMatchObject({pin:result.pin,slot:slot(n),census:{strictness:'migration',valid:true,unknown:0},restarters:{strictness:'migration',ok:true}});
    const {name,bytes,sha256}=sample.census.writers,actual=read(name);
    expect([actual.length,sha(actual)]).toEqual([bytes,sha256]);
    expect(JSON.parse(actual.toString())).toMatchObject({strictness:'migration',unknown:0,homes:[]});
  }
  fake.scan.boot='stale';await expect(cold(83)).rejects.toThrow('migration-quiet-required');
  fake.scan.boot=fake.boot;fake.blocked=true;await expect(cold(84)).rejects.toThrow('migration-restarters-required');
  fake.missingRestarters=true;await expect(cold(85)).rejects.toThrow('trial-cold-read-missing');
  for(const n of [83,84,85])expect(()=>readFileSync(artifactPath(site,run,from.action,slot(n),'cold-read.json'))).toThrow();
});
it('rejects missing checkpoint and inhibition evidence without changing admission',async()=>{
  const {handlers,site,q,head,permit,from}=await fixture();
  const refresh=()=>handlers.refresh(site,q('refresh'),{head,kind:'permit',pin:permit});
  const journal=artifactPath(site,run,from.action,'act','site-inhibition.json');
  const bytes=readFileSync(journal);unlinkSync(journal);
  await expect(refresh()).rejects.toThrow('trial-inhibition-missing');writeFileSync(journal,bytes,{mode:0o600});
  unlinkSync(artifactPath(site,run,from.action,'act','site-fence.json'));
  await expect(refresh()).rejects.toThrow('trial-checkpoint-missing');
  expect(await readAdmission(site.root)).toMatchObject({mode:'closed',run});
});
it('allows a clean settlement only for the pending child and refuses a changed head',async()=>{
  const {site,head,bindings,retained}=await fixture('settle');
  const {grant,record}=await physicalTrialGrant(site,run,head,bindings);
  await withTrialWorker(site,grant,async worker=>{
    const enrollment=journalWriterEnrollment(record.discovery.roots,record.writers);
    const exclusion=productionWriterExclusion(record.current,enrollment);
    await exclusion(site,fake.inventory);
    await expect(productionWriterExclusion(record.current,enrollment,'catalog:retire')(site,fake.inventory)).rejects.toThrow('trial-settle-grant-missing');
    fake.scan.unknown=1;await expect(exclusion(site,fake.inventory)).rejects.toThrow();
    writeFileSync(join(retained,'log.json'),'{}');await expect(worker.roster()).rejects.toThrow('trial-head-mismatch');
  });
});
it('refuses legacy settlement before opening the held store without scoped grants',async()=>{
  const {site,head,bindings,directory}=await fixture('settle');
  const file=join(site.root,'held.db'),proc=join(site.root,'proc'),uid=process.getuid!();
  fake.scans=0;fake.proc=proc;
  writeFileSync(file,'fixture',{mode:0o600});writeFileSync(file+'-wal','',{mode:0o600});
  mkdirSync(join(proc,'200/fd'),{recursive:true,mode:0o700});
  writeFileSync(join(proc,'mounts'),'proc /proc proc rw 0 0\n');writeFileSync(join(proc,'locks'),'');
  writeFileSync(join(proc,'200/stat'),'200 (fixture) S 1');writeFileSync(join(proc,'200/status'),`Uid: ${uid} ${uid} ${uid} ${uid}\n`);
  symlinkSync(file,join(proc,'200/fd/4'));
  fake.inventory={...fake.inventory,stores:[file]};
  const {grant,record}=await physicalTrialGrant(site,run,head,bindings);
  const child=record.state.children.at(-1)!;
  const inv=encoded(fake.inventory),from={run,action:d,slot:'act'};
  mkdirSync(join(directory,d,'act'),{recursive:true,mode:0o700});
  writeFileSync(join(directory,d,'act/inventory.json'),inv,{mode:0o600});
  const input=encoded({version:1,verb:'db:settle',inventory:{from,artifact:{name:'inventory.json',sha256:sha(inv),bytes:inv.length}}});
  const q:Request={version:1,run,step:'prepare',verb:'db:settle',role:'act',action:child.action,nonce:child.nonce,revision:child.revision,intentAt:child.intentAt,
    parent:child.parent,ordinal:child.ordinal,target:machine,workerSha256:child.worker,specSha256:record.state.specSha256,inputsSha256:sha(input),input:{name:'spec.json',sha256:record.state.specSha256,bytes:encoded(record.approved).length}};
  for(const slot of ['act','inputs'])mkdirSync(join(directory,q.action,slot),{recursive:true,mode:0o700});
  writeFileSync(join(directory,q.action,'inputs/inputs.json'),input,{mode:0o600});
  await withTrialWorker(site,grant,async worker=>{
    const provider=worker.providers().get('db:settle')!;
    await expect(provider.act(site,q)).rejects.toThrow('invalid-input');
    expect(fake.scans).toBe(0);expect(readFileSync(file+'-wal')).toHaveLength(0);
  });
});
it('settles a paused site before planning even when the original owner did not stop',async()=>{
  const {handlers,site,q,head,replay}=await fixture('paused-owner');
  fake.processOverride=async(_,rows)=>({...fake.scan,rows:rows.map(row=>({home:row.home,presence:{sessionId:row.home.sessionId,pid:42,startIdentity:'prior'},
    process:{kind:'live',uid:row.uid,pid:42,birth:'prior',pi:true},terminal:{id:row.terminal,core:row.core,cwd:row.cwd,createdAt:row.createdAt}}))}) as unknown as ProcessSnapshot;
  const root=replay().roots.find(r=>r.intent.target===machine && r.intent.step==='restore')!.intent.action;
  await handlers.revoke(site,q('revoke'),{head});
  expect(await handlers.settle(site,q('settle'),{head,root})).toEqual({pending:0,syncRevoked:true,launchesRevoked:true});
});
it.each(['before','observing','stopped'] as const)('drops only the absent owner of the authenticated stop: %s',async phase=>{
  const {site,replay,spec,scenario,ports}=await fixture('stopped'),done=replay();
  const revision=done.targets.find(t=>t.target===machine)!.history.find(e=>e.intent.step==='stop')!.revision-(phase==='before'?1:0);
  const state=phase==='stopped'?done:replayMigration({...scenario.log,revision,journal:scenario.log.journal.slice(0,revision)},spec,ports);
  const platform=descriptors.ledgerPlatform(process.platform);
  const spy=vi.spyOn(descriptors,'ledgerPlatform').mockReturnValue({...platform,probe:async()=>null});
  onTestFinished(()=>spy.mockRestore());
  async function pins(birth:string){
    const enrollment=journalWriterEnrollment([site.root],async()=>({machine,specSha256:state.specSha256,revision:state.revision,
      authority:{rosterSha256:fake.snapshot.rosterSha256,formerWritersSha256:fake.snapshot.writers.formerWritersSha256,snapshot:spec.snapshots![machine]},
      pins:[{pid:42,uid:1,role:'owner',birth,boot:fake.boot,path:'/node',executable:d,argvSha256:d}]}));
    return enrollment.pins(state,site,fake.inventory);
  }
  await expect(pins('other')).rejects.toThrow();
  if(phase==='before')await expect(pins('prior')).rejects.toThrow('trial-roster-unproven');
  else await expect(pins('prior')).resolves.toEqual([]);
});
it.each(['failed','early'] as const)('restores a stopped site before planning after %s',async phase=>{
  const {handlers,site,q,head,replay}=await fixture(phase);
  const state=replay(),root=state.roots.find(r=>r.intent.target===machine && r.intent.step==='restore')!.intent.action;
  expect(state.progress.plan).toBeNull();
  await handlers.revoke(site,q('revoke'),{head});
  expect(await handlers.settle(site,q('settle'),{head,root})).toEqual({pending:0,syncRevoked:true,launchesRevoked:true});
  const arm=await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'resume'}});
  expect(arm.ref.artifact.name).toBe('arm.json');
  expect(JSON.parse(readFileSync(artifactPath(site,run,root,arm.ref.from.slot,arm.ref.artifact.name),'utf8')).clean).toBe(false);
  const proof=await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'verify',launches:[]}});
  await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'finish',proof}});
  expect(await readAdmission(site.root)).toMatchObject({mode:'normal'});
});
it.each(['trial','apply'] as const)('restores a %s site after a settled failed sync',async mode=>{
  const {handlers,site,q,head,replay}=await fixture('sync-failed',mode);
  const state=replay(),root=state.roots.find(r=>r.intent.target===machine && r.intent.step==='restore')!.intent.action;
  expect(state.progress.plan).toBeNull();
  await handlers.revoke(site,q('revoke'),{head});await handlers.settle(site,q('settle'),{head,root});
  const arm=await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'resume'}});
  expect(arm.ref.artifact.name).toBe('arm.json');
  const proof=await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'verify',launches:[]}});
  await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'finish',proof}});
  expect(await readAdmission(site.root)).toMatchObject({mode:'normal'});
});

it.each(['program','record'] as const)('refuses a substituted stopped terminal %s before resuming services',async change=>{
  const f=await fixture('partial','trial',hub),state=f.replay(),rows=f.documents.sessions as Session[];
  const root=state.roots.find(r=>r.intent.target===hub && r.intent.step==='restore')!.intent.action;
  const simulation=await configurePartialRecovery(f);
  await f.handlers.revoke(f.site,f.q('revoke'),{head:f.head});
  const {pin}=stoppedCensus(state,f.site,rows[0]);
  const file=change==='program'?join(f.site.root,'pi'):join(f.site.runDir,run,`terminal-${pin.launchSha256}.json`);
  writeFileSync(file,'substitution');
  await expect(f.handlers.settle(f.site,f.q('settle'),{head:f.head,root})).rejects.toThrow('trial-launch-stale');
  expect(simulation.servicesRestored()).toBe(false);
  expect(simulation.launches).toEqual([]);
  expect(await readAdmission(f.site.root)).toMatchObject({mode:'closed'});
});

it.each(['trial','apply','v14'] as const)('recovers a receipt-backed partial %s roster through the retained actor and replays without another launch',async variant=>{
  const mode=variant==='v14'?'trial':variant;
  fake.v14=variant==='v14';
  const f=await fixture('partial',mode,hub);
  const rows=f.documents.sessions as import('../deploy-wire').Session[];
  expect(rows).toHaveLength(3);
  const state=f.replay(),root=state.roots.find(r=>r.intent.target===hub && r.intent.step==='restore')!.intent.action;
  const stops=rows.slice(0,2);
  expect(stops.map(row=>stoppedCensus(state,f.site,row).pin.session)).toEqual(stops.map(row=>row.home.sessionId));
  const simulation=await configurePartialRecovery(f);
  expect(f.documents).not.toHaveProperty('launches');
  expect(simulation.unchanged).toBe(rows[2].home.sessionId);
  await f.handlers.revoke(f.site,f.q('revoke'),{head:f.head});
  const aggregate=partialAggregate(f,state,root);
  const receipt=await restoreTrial(aggregate.driver,null,rows,aggregate.ports);
  for(const action of simulation.actions.values())expect(readdirSync(join(f.site.runDir,run,action,'act')).filter(name=>name.startsWith('recovery-census-')).length).toBeGreaterThanOrEqual(2);
  expect(receipt.artifact.name).toBe(mode==='apply'?'apply-restore.json':'trial.json');
  expect(await readAdmission(f.site.root)).toMatchObject({mode:'normal'});
  const expected=[stops[1].home.sessionId,stops[0].home.sessionId];
  expect(simulation.launches).toEqual(expected);
  expect(simulation.servicesRestored()).toBe(true);
  for(const row of stops){
    const action=simulation.actions.get(row.home.sessionId)!;
    const evidence=(name:string)=>JSON.parse(readFileSync(artifactPath(f.site,run,action,'act',name),'utf8'));
    if(fake.v14){
      const samples=readdirSync(join(f.site.runDir,run,action,'act')).filter(name=>name.startsWith('recovery-census-')).map(evidence);
      expect(samples).toContainEqual(expect.objectContaining({valid:false,unknown:expect.any(Number),turns:expect.arrayContaining([
        expect.objectContaining({session:row.home.sessionId,state:'unproven',reason:'v14-no-turn-renewal',renewedAt:null})])}));
    }
    expect(evidence('exact-begin.json')).toMatchObject({operation:{id:action,kind:'exact-session-launch',args:{sessionId:row.home.sessionId}}});
    expect(readdirSync(join(f.site.runDir,run,action,'act')).filter(name=>/^exact-[0-9]+[.]json$/.test(name)).map(evidence))
      .toContainEqual(expect.objectContaining({action:'exact-terminal',result:{terminalId:expect.any(String)}}));
    const inputs=JSON.parse(readFileSync(artifactPath(f.site,run,action,'inputs','inputs.json'),'utf8'));
    expect(inputs).toMatchObject({strict:'migration',sessions:stops,census:stoppedCensus(state,f.site,row).ref,pi:{path:join(f.site.root,'pi'),sha256:sha('fixture pi')},core:route});
    expect(readBoundLaunch(f.site.root,action)).toBeNull();
    const completed=readCompletedLaunch(f.site.root,run,2,row.home.sessionId,action);
    expect(completed).toMatchObject({session:row.home.sessionId,permit:{run,generation:2,action}});
    expect(completed).not.toHaveProperty('tokenSha256');
    expect(readCompletedLaunch(f.site.root,run,3,row.home.sessionId,action)).toBeNull();
    expect(readCompletedLaunch(f.site.root,id(777),2,row.home.sessionId,action)).toBeNull();
    expect(readCompletedLaunch(f.site.root,run,2,rows[2].home.sessionId,action)).toBeNull();
  }
  expect(await restoreTrial(aggregate.driver,null,rows,aggregate.ports)).toEqual(receipt);
  expect(simulation.launches).toEqual(expected);
  const changed=simulation.actions.get(expected[0])!,slot=join(f.site.runDir,run,changed,'act');
  const reply=readdirSync(slot).filter(name=>/^exact-[0-9]+[.]json$/.test(name)).find(name=>JSON.parse(readFileSync(join(slot,name),'utf8')).action==='exact-terminal')!;
  const path=join(slot,reply),saved=JSON.parse(readFileSync(path,'utf8'));
  f.write(path,{...saved,result:{terminalId:'t999'}});
  await expect(restoreTrial(aggregate.driver,null,rows,aggregate.ports)).rejects.toThrow('launch-unsettled');
  expect(simulation.launches).toEqual(expected);
  expect(simulation.servicesRestored()).toBe(true);
});
it.each(['available','unavailable','missing-admission','conflicting-admission','before-root'] as const)('handles a closed pause failure with recovery %s',async keep=>{
  const keepJoin=vi.spyOn(managerRecovery,'requireKeepRecoveryJoin').mockImplementation(()=>{if(keep==='unavailable' || keep==='before-root')throw Error('keep-recovery-unavailable');});
  onTestFinished(()=>keepJoin.mockRestore());
  const f=await fixture('partial','trial',hub), log=f.scenario.log;
  const completion=log.journal.findIndex(row=>row.event.kind==='success' && row.event.step==='pause' && row.event.target===hub);
  expect(completion).toBeGreaterThan(0);
  log.journal.splice(completion+1);
  log.journal[completion].event={kind:'failed',step:'pause',target:hub,action:(log.journal[completion].event as {action:string}).action,reason:'explicit-failure'};
  log.revision=log.journal.length;
  expect(()=>f.replay()).not.toThrow();
  f.ports.confirmedRevocations=(_spec,revoked)=>revoked.sites.map(site=>site.machine);
  const root=f.ports.actionId(run,hub,'restore',hash(f.spec),3);
  if(keep!=='before-root'){
    f.scenario.add({kind:'revoke-permits'});
    expect(()=>f.replay()).not.toThrow();
    f.scenario.add({kind:'begin',step:'restore',target:hub,action:root});
  }
  const state=f.replay(), entry=state.targets.find(target=>target.target===hub)!.history.at(-1)!;
  expect(entry.result).toMatchObject({kind:'failed',reason:'explicit-failure'});
  expect(changedTrialSites(state)).toEqual([hub]);
  const request:Request={version:1,run,step:'pause',verb:'pause',role:'act',action:entry.intent.action,nonce:entry.nonce,revision:entry.revision,
    intentAt:entry.intentAt,parent:run,ordinal:entry.ordinal,target:hub,workerSha256:f.spec.workers[hub],specSha256:state.specSha256,
    inputsSha256:entry.inputsSha256??null,input:{name:'spec.json',sha256:state.specSha256,bytes:encoded(f.spec).length}};
  const actionDir=join(f.site.runDir,run,request.action,'act'),writeAction=(name:string,value:unknown)=>f.write(join(actionDir,name),value);
  rmSync(join(actionDir,'ledger-permit.json'));
  writeAction('request.json',encodeRequest(request));
  writeAction('receipt.json',encodeReceipt({version:1,run,action:request.action,machine:hub,role:'act',nonce:request.nonce,
    workerSha256:request.workerSha256,boot:fake.boot,outcome:'failed',artifacts:[]}));
  writeAction('stop-revoked.json',{run,machine:hub,generation:2,specSha256:state.specSha256});
  const fence=JSON.parse(readFileSync(join(actionDir,'site-fence.json'),'utf8'));
  const checkpoint={generation:fence.generation,boot:fence.boot,startedAt:fence.startedAt};
  const journal=JSON.parse(readFileSync(join(actionDir,'site-inhibition.json'),'utf8'));
  recordPauseHold(f.site,request,{binding:hash(['cut',hub]),fence:checkpoint,journal,shimAction:actionId(request.action,hub,'pause',state.specSha256,0)});
  const writerAuthority=writerDocument({machine:hub,specSha256:state.specSha256,revision:state.revision,snapshot:f.spec.snapshots![hub],
    rosterSha256:fake.snapshot.rosterSha256,writers:fake.snapshot.writers});
  const approved={spec:f.spec,documents:f.documents},body={approvedSha256:hash(approved),seq:0,prev:null,log,documents:{'writer-authority':writerAuthority,
    'journal-evidence':{machine:hub,logSha256:hash(log),sync:null}}};
  f.head=hash(body);
  for(const [name,value] of [['approved.json',approved],['log.json',{...body,digest:f.head}]] as const){
    const path=join(f.retained,name),next=`${path}.next`;writeFileSync(next,encoded(value),{mode:0o600,flag:'wx'});renameSync(next,path);
  }
  const rows=f.documents.sessions as Session[],boot=rows[0].boot,uid=rows[0].uid;
  fake.processOverride=async(_site,requested)=>({boot,uid,jobs:[],busy:[],details:[],auxiliaries:[],holders:[],unknown:0,unknownWriters:[],rosterProblems:[],absent:[],
    rows:requested.map(row=>({presence:{version:1,sessionId:row.home.sessionId,pid:row.home.owner!.pid,startIdentity:row.home.owner!.birth,sessionFile:row.file,
      sessionName:null,kind:'top-level',mode:'tui',extensionArguments:[],hcAddress:row.terminal,selection:{provider:row.provider,model:row.model,thinking:row.thinking},
      build:{sha:'dd8901f',builtAt:'2026-01-01T00:00:00.000Z',version:'1.2.3',dirty:false},turn:{active:true,since:1,seq:1,renewedAt:1}},
      lock:{identity:{pid:row.home.owner!.pid,startIdentity:row.home.owner!.birth},bootId:boot,pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:'old'},
      process:{kind:'live',pid:row.home.owner!.pid,birth:row.home.owner!.birth,uid,pi:true,executable:'/fixture/pi'},
      terminal:{id:row.terminal,address:row.terminal,core:row.core,placement:row.placement,createdAt:row.createdAt,pid:row.home.owner!.pid,birth:row.home.owner!.birth,cwd:row.cwd,members:[]},home:row.home}))}) as unknown as ProcessSnapshot;
  const live=await fake.processOverride(f.site,rows);
  fake.scan={...fake.scan,boot,uid,rows:live.rows,brokers:[{pid:9901,birth:'broker-birth',clients:rows.map(row=>row.home.sessionId)}]};
  f.write(join(f.site.agentDir,'intercom','broker-build.json'),{version:1,pid:9901,birth:'broker-birth',boot,sha256:sha('broker')});
  let managerCalls=0;
  f.bindings.launch.exited=async()=>true;
  fake.managerRestore=jobs=>{managerCalls++;fake.jobs=jobs.map(job=>job.active?{...job,pid:902,birth:'new-service'}:job);};
  expect(fake.jobs.every(job=>!job.active)).toBe(true);
  expect(readFileSync(f.loader,'utf8')).not.toBe('original');
  if(keep==='before-root'){
    expect(state.outcome).toBe('blocked');
    expect(state.roots).toEqual([]);
    await expect(f.handlers['recover-manager'](f.site,f.q('recover-manager'),{head:f.head,nonce:id(700)}))
      .resolves.toEqual({status:'held',reason:'keep-recovery-unavailable'});
    expect(managerCalls).toBe(0);
    return;
  }
  await f.handlers.revoke(f.site,f.q('revoke'),{head:f.head});
  const aggregate=partialAggregate(f,state,root);
  if(keep==='unavailable'){
    await expect(restoreTrial(aggregate.driver,null,rows,aggregate.ports)).rejects.toThrow('keep-recovery-unavailable');
    expect(managerCalls).toBe(0);
    expect(readFileSync(f.loader,'utf8')).not.toBe('original');
    expect(await readAdmission(f.site.root)).not.toMatchObject({mode:'normal'});
    return;
  }
  const restoreRoot=state.roots.find(row=>row.intent.action===root)!;
  const finishAction=actionId(run,hub,'finish',state.specSha256,restoreRoot.ordinal+1);
  if(keep==='missing-admission' || keep==='conflicting-admission'){
    const normal=aggregate.ports.normal;
    aggregate.ports.normal=async(...args)=>{
      await normal(...args);
      const file=artifactPath(f.site,run,finishAction,'act','admission-restored.json');
      if(keep==='missing-admission')unlinkSync(file);else writeFileSync(file,encoded({version:1,mode:'normal',previous:d}),{mode:0o600});
    };
    await expect(restoreTrial(aggregate.driver,null,rows,aggregate.ports)).rejects.toThrow('admission-recovery-unproven');
    return;
  }
  const receipt=await restoreTrial(aggregate.driver,null,rows,aggregate.ports);
  expect(receipt.artifact.name).toBe('trial.json');
  expect(await readAdmission(f.site.root)).toMatchObject({mode:'normal'});
  expect(readFileSync(f.loader,'utf8')).toBe('original');
  expect(fake.jobs.map(job=>job.active)).toEqual([true,false]);
  expect(managerCalls).toBe(1);
  expect(await restoreTrial(aggregate.driver,null,rows,aggregate.ports)).toEqual(receipt);
  expect(managerCalls).toBe(1);
  expect(existsSync(join(actionDir,'ledger-permit.json'))).toBe(false);
  const shimAction=actionId(request.action,hub,'pause',state.specSha256,0);
  expect(existsSync(artifactPath(f.site,run,shimAction,'act','shim-recovered.json'))).toBe(true);
  expect(existsSync(artifactPath(f.site,run,finishAction,'act','admission-restored.json'))).toBe(true);
  const proof=f.scenario.proof('restored',hub,root);f.scenario.add({kind:'finish',action:root,pin:proof});f.scenario.add({kind:'close',outcome:'trial-restored',effects:[]});
  expect(f.replay().outcome).toBe('trial-restored');
});

it.each(['writer','restarter'])('holds before a protected launch when the fresh %s census fails',async problem=>{
  const f=await fixture('partial','apply',hub),state=f.replay();
  const root=state.roots.find(r=>r.intent.target===hub && r.intent.step==='restore')!.intent.action;
  const simulation=await configurePartialRecovery(f);
  await f.handlers.revoke(f.site,f.q('revoke'),{head:f.head});
  const aggregate=partialAggregate(f,state,root);
  if(problem==='writer')fake.scan.unknown=1;else fake.blocked=true;
  await expect(restoreTrial(aggregate.driver,null,f.documents.sessions as Session[],aggregate.ports)).rejects.toThrow(problem==='writer'?'writer-unknown':'trigger-drift');
  expect(simulation.launches).toEqual([]);
});
function partialAggregate(f:Awaited<ReturnType<typeof fixture>>,state:ReturnType<Awaited<ReturnType<typeof fixture>>['replay']>,root:string):{driver:Driver;ports:RestorePorts}{
  const stored=new Map<string,Buffer>(),normal=new Set<string>(),guarded=new Map<string,Pin>();let ordinal=0;
  const makePin=(machine:string,name:string,value:unknown):Pin=>{
    const data=encoded(value),from={run,action:root,slot:`observe-${(++ordinal).toString(16).padStart(32,'0')}`};
    const pin={machine,ref:{from,artifact:{name,bytes:data.length,sha256:sha(data)}}};stored.set(canonicalJson(pin),data);return pin;
  };
  const read=async(machine:string,ref:Pin['ref'])=>stored.get(canonicalJson({machine,ref}))??readFileSync(artifactPath(f.site,run,ref.from.action,ref.from.slot,ref.artifact.name));
  const driver={run:state,cut:f.spec.cut,sites:changedTrialSites(state),check:async()=>{},read,effect:die,transfer:die} as unknown as Driver;
  const dispatch=(operation:import('../deploy-ledger-restore').RestoreOperation)=>f.handlers.dispatch(f.site,f.q('dispatch'),{head:f.head,root,operation});
  let hubArm:Record<string,unknown>|undefined;
  const peerArm=new Map<string,Record<string,unknown>>();
  const ports:RestorePorts={
    async settle(){await f.handlers.settle(f.site,f.q('settle'),{head:f.head,root});},
    async restore(machine){
      if(machine===f.site.machine){const pin=await dispatch({step:'resume'});hubArm=JSON.parse((await read(machine,pin.ref)).toString());return pin;}
      if(!hubArm)throw Error('hub must arm first');
      const arm={...hubArm,machine,build:f.spec.cut.old[machine],owners:[],services:[],completed:guarded.get(machine)??null};
      peerArm.set(machine,arm);return makePin(machine,'arm.json',arm);
    },
    restart:async(machine,row)=>{if(machine!==f.site.machine)throw Error('unexpected peer restart');return dispatch({step:'restart',row});},
    async verify(machine,launches){
      if(machine===f.site.machine)return dispatch({step:'verify',launches});
      const arm=peerArm.get(machine)!;
      const done=normal.has(machine),value={run,machine,generation:2,cut:sha(encoded(f.spec.cut)),build:f.spec.cut.old[machine],install:false,firstApply:null,
        syncRevoked:true,launchesRevoked:true,delivery:null,unknown:0,services:[],shim:arm.shim,launches:[],owners:[],brokers:[],admission:done?'normal':'roster',triggersRestored:done};
      const pin=makePin(machine,'verified.json',value);if(!done)guarded.set(machine,pin);return pin;
    },
    async normal(machine,proof){if(machine===f.site.machine)await dispatch({step:'finish',proof});else normal.add(machine);},
  };
  return {driver,ports};
}

async function configurePartialRecovery(f:Awaited<ReturnType<typeof fixture>>):Promise<{unchanged:string;launches:string[];actions:Map<string,string>;servicesRestored():boolean}>{
  const rows=f.documents.sessions as Session[],stopped=rows.slice(0,2),unchanged=rows[2],state=f.replay();
  const root=state.roots.find(r=>r.intent.target===f.site.machine && r.intent.step==='restore')!;
  const boot=rows[0].boot,uid=rows[0].uid,build={sha:'dd8901f',builtAt:'2026-01-01T00:00:00.000Z',version:'1.2.3',dirty:false};
  const pi=join(f.site.root,'pi'),created=new Map<string,unknown>();
  const locks:Awaited<ReturnType<typeof claimIdLock>>[]=[],childWork:Promise<void>[]=[];
  onTestFinished(async()=>{for(const work of childWork)await work.catch(()=>{});for(const lock of locks)await lock.release().catch(()=>{});});
  const launcher={pid:process.pid,startIdentity:'launcher-birth'},stateRoot=join(f.site.root,'herdr');
  const leases=createSessionLeases(stateRoot),presence=createProcessPresence(stateRoot);
  const children=new Map<string,{pid:number;birth:string;terminal:string;action:string;argv:readonly string[]}>();
  const probe=async(pid:number)=>pid===launcher.pid?{kind:'live' as const,startIdentity:launcher.startIdentity}:
    [...children.values()].some(child=>child.pid===pid)?{kind:'live' as const,startIdentity:[...children.values()].find(child=>child.pid===pid)!.birth}:{kind:'absent' as const};
  const launches:string[]=[],broker={kind:'broker',pid:9901,birth:'broker-birth',uid},brokerSha=sha('broker');
  f.write(join(f.site.agentDir,'intercom','broker-build.json'),{version:1,pid:broker.pid,birth:broker.birth,boot,sha256:brokerSha});
  const selection=(row:Session)=>({provider:row.provider,model:row.model,thinking:row.thinking});
  const processRow=(row:Session)=>{
    const child=children.get(row.home.sessionId),owner=child?{pid:child.pid,birth:child.birth}:row.home.owner!,terminal=child?.terminal??row.terminal;
    return {presence:{version:1,sessionId:row.home.sessionId,pid:owner.pid,startIdentity:owner.birth,sessionFile:row.file,sessionName:null,kind:'top-level',mode:'tui',
      extensionArguments:[],hcAddress:terminal,selection:selection(row),build,...(fake.v14?{}:{turn:{active:!child,since:1,seq:1,renewedAt:1}})},lock:{identity:{pid:owner.pid,startIdentity:owner.birth},bootId:boot,pendingOperationId:null,
      pendingFile:null,pendingCoreId:null,operationId:child?.action??'old'},process:{kind:'live',pid:owner.pid,birth:owner.birth,uid,pi:true,executable:pi},
      terminal:{id:terminal,address:terminal,core:row.core,placement:row.placement,createdAt:child?100+owner.pid:row.createdAt,pid:owner.pid,birth:owner.birth,cwd:row.cwd,members:[]},
      home:{...row.home,role:'ordinary',owner}};
  };
  const snapshot=async(_site:Site,requested:readonly Session[]):Promise<ProcessSnapshot>=>({boot,uid,jobs:[],busy:[],details:[],auxiliaries:[broker],holders:[],unknown:0,
    unknownWriters:[],rosterProblems:[],absent:stopped.map(row=>row.home.owner!),rows:requested.filter(row=>row.home.sessionId===unchanged.home.sessionId || children.has(row.home.sessionId)).map(processRow)}) as unknown as ProcessSnapshot;
  fake.processOverride=snapshot;fake.actualLock=true;
  fake.scan={...fake.scan,boot,rows:rows as unknown as StrictSnapshot['rows'],brokers:[{pid:broker.pid,birth:broker.birth,clients:rows.map(row=>row.home.sessionId)}]};
  let managerCalls=0;
  fake.managerRestore=jobs=>{managerCalls++;fake.jobs=jobs.map(job=>job.active?{...job,pid:902,birth:'new-service'}:job);};
  const actions=new Map(stopped.map((row,index)=>[row.home.sessionId,actionId(run,f.site.machine,'restart',hash(f.spec),root.ordinal+1+index)]));
  f.documents['broker-sha256']=brokerSha;
  const approved={spec:f.spec,documents:f.documents},body={approvedSha256:hash(approved),seq:0,prev:null,log:f.scenario.log,documents:JSON.parse(readFileSync(join(f.retained,'log.json'),'utf8')).documents};
  f.head=hash(body);
  for(const [name,value] of [['approved.json',approved],['log.json',{...body,digest:f.head}]] as const){
    const path=join(f.retained,name),next=`${path}.next`;
    writeFileSync(next,encoded(value),{mode:0o600,flag:'wx'});renameSync(next,path);
  }
  const hc={async coreId(){return 'core';},async terminals(){return {complete:true,terminals:[...children.values()].map(child=>({id:child.terminal,state:'live' as const}))};},
    async run(){throw Error('ordinary transport forbidden');}};
  // The fake child can only bind after terminalRun releases the spawn lock.
  // Drive the launch clock from that child's adoption, not from disk latency.
  const started=new Map<string,(work:Promise<void>)=>void>();
  const ports={readInputs,setLabels:async()=>{},verifyCore:async()=>true,verifyHome:async()=>true,modelAvailable:async()=>true,
    exact:async(_site:Site,_inputs:unknown,q:Request)=>{
      let elapsed=0;
      const adopted=new Promise<void>(resolve=>started.set(q.action,resolve));
      void adopted.catch(()=>{}); // The child may fail before the first wait.
      return {hc,base:{leases,processInventory:{leases,presence,processes:async()=>[],probe},processIdentity:launcher,
        env:{SPIDER_GLOBAL_ROOT:f.site.root,PI_CODING_AGENT_DIR:f.site.agentDir},bootId:async()=>boot,limits:async()=>({soft:1024,hard:100000}),shell:'/bin/sh',
        machineId:f.site.machine,core:{session:'fixture',socket:'/socket',coreId:'core'},launchMs:1000,reconcileMs:1000,
        now:()=>elapsed,wait:async(ms:number)=>{await adopted;elapsed+=ms;}}};
    },
    replayInfo:async(_site:Site,_core:unknown,terminal:string)=>created.get(terminal),
    terminalInfo:async(_site:Site,_core:unknown,terminal:string)=>{const entry=[...children.entries()].find(([,child])=>child.terminal===terminal)!;
      return {core:'core',terminal,live:true,cwd:f.site.root,session:entry[0],operation:entry[1].action,pid:entry[1].pid,argv:entry[1].argv};},
    observeUnbound:async()=> 'absent' as const,
    terminalRun:async(_core:unknown,request:PiSpawnRequest)=>{
      if(fake.jobs.length!==2 || !fake.jobs[0].active || fake.jobs[1].active)throw Error('managers not restored');
      const session=String(request.sessionId),index=stopped.findIndex(row=>row.home.sessionId===session),row=stopped[index];
      const action=actions.get(session)!,child={pid:10001+index,birth:`new-${index}`,terminal:`t${index+10}`,action,argv:[...request.argv]};
      created.set(child.terminal,{keep:(request as {keep?:boolean}).keep,argv:request.argv,cwd:request.cwd,restart_env:request.env,labels:request.terminal!.labels,
        address:child.terminal,pid:child.pid,state:'live',created_ms:100+child.pid});
      const credential=takeLaunchFile(f.site.root,request.env.SPIDER_DEPLOY_LAUNCH_FILE!,{...request.env});
      const work=(async()=>{
        if(!await bindLaunch(f.site.root,session,credential,{pid:child.pid,birth:child.birth}))throw Error('binding failed');
        children.set(session,child);
        const handoff=await readLaunchHandoff(stateRoot,join(stateRoot,'handoffs',`${action}.json`),session,row.file);
        const lock=await claimIdLock(stateRoot,session,{pid:child.pid,startIdentity:child.birth},probe,{bootId:async()=>boot,handoff:{operationId:action,nonce:handoff.nonce,file:row.file}});
        locks.push(lock);await leases.adopt(row.file,handoff.leaseToken,{pid:child.pid,startIdentity:child.birth});await removeLaunchHandoff(stateRoot,action);
      })();
      childWork.push(work);started.get(action)!(work);
      launches.push(session);return {terminal:child.terminal};
    },
  } as unknown as RestartPorts;
  f.bindings.launch.restart=ports;f.bindings.launch.exited=async()=>true;
  return {unchanged:unchanged.home.sessionId,launches,actions,
    servicesRestored:()=>managerCalls===1 && fake.jobs.length===2 && fake.jobs[0].active && !fake.jobs[1].active};
}

it('restores a pre-latch apply site through the retained recovery actor',async()=>{
  const {handlers,site,q,head,replay}=await fixture('early','apply');
  const state=replay(),root=state.roots.find(r=>r.intent.target===machine && r.intent.step==='restore')!.intent.action;
  await handlers.revoke(site,q('revoke'),{head});
  expect(await handlers.settle(site,q('settle'),{head,root})).toEqual({pending:0,syncRevoked:true,launchesRevoked:true});
  expect(await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'resume'}})).toMatchObject({ref:{artifact:{name:'arm.json'}}});
  const proof=await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'verify',launches:[]}});
  await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'finish',proof}});
  expect(await readAdmission(site.root)).toMatchObject({mode:'normal'});
});

it('does not arm services with a sync closure from another revision',async()=>{
  const f=await fixture('restore'),state=f.replay();
  const root=state.roots.find(r=>r.intent.target===machine && r.intent.step==='restore')!.intent.action;
  const log=join(f.retained,'log.json'),{digest:_,...body}=JSON.parse(readFileSync(log,'utf8'));
  body.documents['journal-evidence'].logSha256=d;
  const head=hash(body);
  f.write(log,{...body,digest:head});
  await f.handlers.revoke(f.site,f.q('revoke'),{head});
  await expect(f.handlers.settle(f.site,f.q('settle'),{head,root})).rejects.toThrow('trial-revocation-missing');
  expect(await readAdmission(f.site.root)).toMatchObject({mode:'closed'});
});

it('replays a settled restore without repeating the actor, and holds while its owner is unresolved',async()=>{
  const {handlers,site,q,head,replay,loader,bindings,documents}=await fixture('restore');
  chmodSync(join(site.root,'extensions'),0o755);
  const root=replay().roots.find(r=>r.intent.target===machine)!.intent.action;
  await handlers.revoke(site,q('revoke'),{head});
  await expect(handlers.settle(site,q('settle'),{head,root:d})).rejects.toThrow('trial-root-missing');
  expect(await handlers.settle(site,q('settle'),{head,root})).toEqual({pending:0,syncRevoked:true,launchesRevoked:true});
  const dispatch=()=>handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'resume'}});
  expect(await dispatch()).toMatchObject({machine,ref:{artifact:{name:'arm.json'}}});
  expect(await readAdmission(site.root)).toMatchObject({mode:'roster'});
  expect(readFileSync(loader,'utf8')).toBe('scripts/release/legacy-wrapper.mjs');
  expect(documents).not.toHaveProperty('launches');
  const grant=replay().roots.find(r=>r.intent.action===root)!;
  const request={action:actionId(run,machine,'resume',replay().specSha256,grant.ordinal+1)};
  const receipt=artifactPath(site,run,request.action,'act','receipt.json'),original=readFileSync(receipt);
  bindings.launch.exited=vi.fn(async()=>false);
  await expect(dispatch()).rejects.toThrow('launch-unsettled');
  bindings.launch.exited=vi.fn(async()=>true);
  expect(await dispatch()).toMatchObject({machine,ref:{artifact:{name:'arm.json'}}});
  expect(readFileSync(receipt)).toEqual(original);
  const verify=()=>handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'verify',launches:[]}});
  const proof=await verify();
  const finish=(pin:Pin)=>handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'finish',proof:pin}});
  await expect(finish({...proof,machine:hub})).rejects.toThrow('trial-finish-proof');
  expect(await finish(proof)).toMatchObject({machine,ref:{artifact:{name:'finish.json'}}});
  expect(await readAdmission(site.root)).toMatchObject({mode:'normal'});
  const replayed=await dispatch();
  expect(replayed.ref.artifact.name).toBe('arm.json');
  expect(readFileSync(receipt)).toEqual(original);
  const observation=await verify(),state=replay();
  const attest=(action:string)=>{
    const from={run,action,slot:'act'},data=canonicalJson({version:1,cut:state.spec.cut,from,restored:[{prior:{machine,generation:2},observation}]});
    const receipt={from,artifact:{name:'trial.json',sha256:sha(data),bytes:Buffer.byteLength(data)}};
    return handlers.attest(site,q('attest'),{head,root,receipt,data});
  };
  const origin=state.roots.find(r=>r.intent.target===hub && r.intent.step==='restore')!.intent.action;
  await expect(attest(root)).rejects.toThrow('trial-attestation-origin');
  expect(await attest(origin)).toMatchObject({kind:'proof',role:'restored',pin:{machine,ref:{artifact:{name:'restored.json'}}}});
  fake.scan.unknown=1;await expect(attest(origin)).rejects.toThrow('trial-writer-unknown');
});

it('rejects a foreign staged sync companion before granting site work',async()=>{
  const {site,bindings,head}=await fixture('paused');
  writeFileSync(join(site.root,'roam/deploy/staged',d,'package/v14-sync.mjs'),'foreign helper');
  await expect(physicalTrialGrant(site,run,head,bindings)).rejects.toThrow('sync-helper');
});

it('refuses a helper when the installed native dependency no longer matches the approved policy',async()=>{
  const {site,head,bindings}=await fixture();
  const file=join(site.root,'node_modules/better-sqlite3/build/Release/better_sqlite3.node');
  mkdirSync(join(file,'..'),{recursive:true,mode:0o700});
  writeFileSync(file,'replaced',{mode:0o600});
  await expect(physicalTrialGrant(site,run,head,bindings)).rejects.toThrow('snapshot-native');
});

it('passes only the retained disposable prefixes to the list and inventory walks',async()=>{
  const {site,head,bindings,write}=await fixture('paused','trial',machine,true);
  const {grant}=await physicalTrialGrant(site,run,head,bindings);
  const scope=await grant.io.preparation.approvedScope(site),root=site.root;
  write(join(root,'roam/machine.json'),{machineId:machine});
  write(join(root,'roam/config.json'),{role:'box',machineId:machine,hubMachineId:hub,coreUnit:'fixture.service'});
  mkdirSync(join(root,'sessions'),{recursive:true});
  const catalog=openSqliteRaw(join(root,'spider.db')),journal=openSqliteRaw(join(root,'roam/journal.db'));
  try {
    catalog.exec('CREATE TABLE projects(project_key TEXT,real_path TEXT,git_common_dir TEXT,repo_key TEXT,db_path TEXT)');
    journal.exec('CREATE TABLE fixture(id INTEGER)');
  } finally {catalog.close();journal.close();}
  const hidden=join(root,'trees','nested','project.db');write(hidden,'not a store');
  expect(listSettlementStores(site,scope).stores).not.toContain(hidden);
  symlinkSync(hidden,join(root,'trees','link'));
  await expect(discoverSources(site,scope)).resolves.toMatchObject({stores:[join(root,'spider.db')]});
});

it('reopens exact immutable publication inputs on the worker without the hub archive',async()=>{
  const {site,head,ports,documents,approval,spec}=await fixture('paused','apply');
  const record=await retainedSite(site,run,{expectedHead:head,ports},'work','apply');
  const manifest=Buffer.from(documents.manifest as string),platforms=Buffer.from(documents.platforms as string);
  const expected=publicationInputs(site.machine,record.approval,manifest,platforms);
  const file=(key:keyof typeof expected)=>{
    const {from,artifact}=expected[key];
    return artifactPath(site,run,from.action,from.slot,artifact.name);
  };
  expect(()=>publicationInputs(site.machine,record.approval,manifest,Buffer.from(platforms.toString().trim()))).toThrow();
  expect(()=>publicationInputs(site.machine,record.approval,Buffer.from('{}'),platforms)).toThrow();
  expect(await retainPublication(record)).toEqual(expected);
  expect(readFileSync(file('approval'))).toEqual(encoded(approval));
  expect(expected.approval.artifact.sha256).toBe(spec.cut.approval);
  expect(readFileSync(file('platforms'))).toEqual(platforms);
  expect(readFileSync(file('manifest'))).toEqual(manifest);
  expect(await retainPublication(record)).toEqual(expected);
  writeFileSync(file('platforms'),'{}');
  await expect(retainPublication(record)).rejects.toThrow('publication-input-conflict');
  expect(readFileSync(file('platforms'),'utf8')).toBe('{}');
});

it('reopens the approved worker tree and the stage actor Node result, never a bootstrap input in its place',async()=>{
  const {site,head,ports,spec,write}=await fixture('paused','apply');
  const record=await retainedSite(site,run,{expectedHead:head,ports},'work','apply');
  const {action}=spec.bootstrap[site.machine],inspection=record.snapshot.staticInspection;
  const node={path:inspection.node,sha256:inspection.nodeSha256};
  const tree=Buffer.from(site.machine);
  const file=(slot:string,name:string)=>artifactPath(site,run,action,slot,name);
  write(file('in','tree.json'),tree);
  write(file('in','node.json'),node);
  expect(()=>workerPublicationStage(record)).toThrow();
  write(file('act','node.json'),node);
  expect(workerPublicationStage(record)).toEqual({node,archiveSha256:spec.archiveSha256,workerSha256:spec.workers[site.machine],
    manifest:{from:spec.bootstrap[site.machine],artifact:{name:'tree.json',sha256:sha(tree),bytes:tree.length}}});
  write(file('act','node.json'),{...node,path:'/different/node'});
  expect(()=>workerPublicationStage(record)).toThrow('publication-node');
  write(file('act','node.json'),node);write(file('in','tree.json'),Buffer.from('changed'));
  expect(()=>workerPublicationStage(record)).toThrow('publication-tree');
});
