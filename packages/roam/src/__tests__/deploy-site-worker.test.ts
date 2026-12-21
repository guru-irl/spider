import {writeNativeFixture} from './deploy-native-fixture';
import {nativeClosureRelPaths} from '../deploy-native-policy';
import {syncHelperPath,type SyncHelpers} from '../deploy-sync-helpers';
import {observeApprovedRoots} from "../deploy-site-producers";
import * as descriptors from '../deploy-ledger-descriptors';
import {sitePreparation} from '../deploy-site-preparation';
import {openSqliteRaw} from '@spider/db-core';
import {listSettlementStores,discoverSources,retiredInventoryFromProof} from '../deploy-ledger-sources';
import {writerDocument} from '../deploy-writer-enrollment';
import * as authority from '../deploy-trial-authority';
import {withTrialRecord} from '../deploy-ledger-grant';
import {join} from 'node:path';
import {chmodSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync,symlinkSync,unlinkSync} from 'node:fs';
import {expect,it,onTestFinished,vi} from 'vitest';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {driveTrial,type TrialOwnerIO} from '../deploy-trial-compose';
import {fixtureBuild} from './deploy-fakes';
import {trialJournal} from './deploy-ledger-journal-fixture';
import {actionId,artifactPath,canonicalJson,type Site,type Request} from '../deploy-wire';
import {replayMigration,type MigrationSpec,type MigrationPorts,type Pin} from '../fleet-migration';
import {workerPins} from '../fleet-record';
import {inertNotice,captureLegacyShim,saveLegacyFence,installLegacyFence} from '../deploy-legacy-shim';
import {setAdmission,readAdmission} from '../deploy-admission';
import {savePause} from '../maintenance-cli';
import {physicalTrialGrant,type SiteBindings} from '../deploy-site-handlers';
import {boundJobSource} from '../deploy-hub-install';
import * as diagnostic from '../diagnostic-snapshot';
import {productionWriterExclusion} from '../deploy-ledger-production';
import {journalWriterEnrollment} from '../deploy-ledger-site-evidence';
import {localCheckpoint} from '../deploy-site-fence';
import {withTrialWorker} from '../deploy-trial-worker';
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
const fake=vi.hoisted(()=>({snapshot:null as unknown as SnapshotFacts,inventory:null as unknown as Inventory,scan:null as unknown as StrictSnapshot,boot:'',blocked:false,jobs:[] as SnapshotFacts['jobs'],missingRestarters:false,crash:false,lock:true,birth:'prior',proc:'',scans:0}));
vi.mock('@spider/herdr/sessions/id-lock',async original=>({...await original<typeof import('@spider/herdr/sessions/id-lock')>(),
  inspectIdLock:async()=>fake.lock?{identity:{pid:42,startIdentity:'prior'},bootId:fake.boot,pendingOperationId:null,pendingFile:null,pendingCoreId:null}:null}));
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
vi.mock('../deploy-ledger-writers',async original=>({...await original<typeof import('../deploy-ledger-writers')>(),formerWritersIndependent:async (site:Site)=>({machine:site.machine,stores:[],state:[],transcripts:[]}),observeLedgerWriters:async()=>fake.scan}));
vi.mock('../deploy-ledger-restarters',async original=>({...await original<typeof import('../deploy-ledger-restarters')>(),async checkLedgerInhibition(...args:Parameters<typeof import('../deploy-ledger-restarters').checkLedgerInhibition>){
  const [site,prior,,,at]=args;
  if(fake.missingRestarters)return undefined;
  if(!fake.blocked)writeFileSync(artifactPath(site,at.run,at.action,at.slot,'inhibited.json'),
    canonicalJson({version:1,run:at.run,generation:2,prior:prior.artifact.sha256}),{mode:0o600,flag:'wx'});
  return {strictness:'migration',ok:!fake.blocked};
}}));
vi.mock('../maintenance-jobs',async original=>({...await original<typeof import('../maintenance-jobs')>(),createDeployManagerPorts:()=>({platform:'linux',uid:process.getuid!()}),createManagerJobs:()=>({observeJobs:async()=>fake.jobs})}));
vi.mock('../deploy-ledger-managers',async original=>({...await original<typeof import('../deploy-ledger-managers')>(),observeRestarters:async()=>({inventory:{entries:[],unknown:[],boot:fake.boot,core:{id:'core',socket:'/socket'}}})}));
vi.mock('../fleet-observe',async original=>{
  const actual=await original<typeof import('../fleet-observe')>();
  return {...actual,publishEvidence(file:string,data:Buffer){
    if(fake.crash && file.endsWith('/no-change.json'))throw Error('interrupted');
    actual.publishEvidence(file,data);
  }};
});
vi.mock('../deploy-site-physical',async original=>({...await original<typeof import('../deploy-site-physical')>(),inspectLegacyInstall:(_site:Site,pin:{treeSha256:string})=>({build:fixtureBuild,treeSha256:pin.treeSha256})}));
const id=(i:number)=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
const encoded=(v:unknown)=>Buffer.from(canonicalJson(v));
const hash=(v:unknown)=>sha(encoded(v));
const all=Array.from({length:8},(_,n)=>id(n+1)),hub=all[0],machine=all[7],run=id(20);
const map=<T>(fn:(m:string,i:number)=>T)=>Object.fromEntries(all.map((m,i)=>[m,fn(m,i)]));
const d=sha('release'),route={socket:'/socket',coreId:'core'};
const die=async():Promise<never>=>{throw Error('unexpected effect');};
async function fixture(phase:'paused'|'settle'|'restore'|'busy'|'unpublished'|'failed'|'early'|'partial'|'stopped'='paused',disposable=false){
  const root=mkdtempSync(join(realpathSync(process.env.SPIDER_GLOBAL_ROOT!), 'site-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const site:Site={root,runDir:join(root,'roam/deploy/runs'),agentDir:root,machine,role:'box'};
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
  const local={platform:process.platform as 'linux'|'darwin',arch:process.arch as 'x64'|'arm64',nodePath:realpathSync(process.execPath),sha256:sha('helper')};
  const helpers:SyncHelpers=map(()=>local),helperFile=syncHelperPath(local);
  write(join(stageDir,`${helperFile}.closure/core.mjs`),Buffer.from('core'));
  entries.push({path:`${helperFile}.closure/core.mjs`,size:4,sha256:sha('core'),exec:false});
  const index=Buffer.from(canonicalJson({v:1,source:{revision:'1'.repeat(40),treeSha256:d},helpers:[{...local,file:helperFile,nodeSha256:d,size:6}]}));
  write(join(stageDir,'v14-helpers.json'),index);
  entries.push({path:'v14-helpers.json',size:index.length,sha256:sha(index),exec:false});
  entries.push({path:helperFile,size:6,sha256:local.sha256,exec:false});entries.sort((a,b)=>a.path<b.path?-1:1);
  const manifest=canonicalJson({version:1,schema:15,archiveSha256:d,releaseSha256:d,readyAt:1000,pi:'1.2.3',lockSha256:d,entries,build:fixtureBuild.join('\n')});
  const approval={version:1,attempt:run,archiveSha256:d,manifestSha256:sha(manifest),platformsSha256:d,hub,controller:id(99),peers:all.slice(1).map(uuid=>({uuid,core:'core'}))};
  const workers=map(m=>sha(m)),settings=map(()=>hash({})),window={start:1000,end:Number.MAX_SAFE_INTEGER};
  const retire=disposable?{[machine]:{expectSha256:d,protectSha256:d,disposablePrefixes:[join(root,'trees')],
    counts:{absent:0,stub:0,legacy:0,staleBinding:0,orphanBinding:0,disposable:1,tables:{projects:1},
      content:{stores:0,openTodos:0,todos:0,decisions:0,runs:0,sessions:0}}}}:undefined;
  const scope={...(retire?{retire}:{}),cohort:all.map(id=>({id,core:'core'})),limits:map(()=>({partBytes:1024,planBytes:1024})),old:workers,release:d,policy:d,helper:helpers,helperManifestSha256:sha(index),window};
  const cut={id:'ledger-v15' as const,mode:'trial' as const,attempt:run,approval:hash(approval),scope:hash(scope),release:d,old:workers,policy:d,helper:scope.helper,helperManifestSha256:scope.helperManifestSha256,window,environment:'isolated' as const};
  const unchanged=phase==='busy'||phase==='unpublished';
  const sessions=unchanged||phase==='partial'||phase==='stopped'?[{home:{machine,sessionId:id(45),owner:{pid:42,birth:'prior'},epoch:1,role:'ordinary' as const,build:'old'},
    kind:'managed' as const,launcher:'herdr-pane' as const,uid:1,createdAt:1,boot,core:'core',terminal:'t2',cwd:root,file:join(root,'session.jsonl'),provider:'test',model:'test',thinking:'low' as const}]:[];
  const spec:MigrationSpec={version:3,retirement:1,schema:15,hub,run,machines:all,readyAt:1000,build:fixtureBuild,archiveSha256:d,releaseSha256:d,authoritySha256:cut.approval,
    scopeSha256:cut.scope,runtime:'node',rosterSha256:hash(map(()=>d)),drainBudgetMs:120000,settings,homes:[{machine:hub,sessionId:id(99),owner:{pid:1,birth:'a'},epoch:1,role:'controller',build:'old'},...sessions.map(s=>s.home)],
    ...workerPins(run,workers),generations:map(()=>2),cut,cutPin:{attempt:run,sha256:d,bytes:42},
    stages:map((_,i)=>({from:{run,action:'stage' as const,slot:`observe-${String(i+1).repeat(32)}`},artifact:{name:'stage.json',bytes:1,sha256:d},receipt:{name:'receipt.json',bytes:1,sha256:d}})),
    snapshots:map((_,i)=>({from:{run,action:'snapshot' as const,slot:`observe-${String(i).repeat(32)}`},artifact:{name:'snapshot.json',bytes:1,sha256:d}}))};
  const inputsByHash=new Map<string,Buffer>();
  const ports:MigrationPorts={actionId:(parent,machine,verb,inputSha256,ordinal)=>hash({parent,machine,verb,inputSha256,ordinal}),verify:()=>true,beforeIntent:async()=>false,
    confirmedRevocations:()=>all,retirement:{scope:()=>scope,read:(_spec,_target,ref)=>{const data=inputsByHash.get(ref.artifact.sha256);if(!data)throw Error('unexpected input');return data;}}};
  const scenario=trialJournal(spec,ports),{log}=scenario;
  if(phase==='paused'||phase==='partial'||unchanged) scenario.pause();else scenario.stop();
  const replay=()=>replayMigration(log,spec,ports);
  const [,stage,pause]=replay().targets[7].history;
  const from={run,action:pause.intent.action,slot:'act'},legacyAction=actionId(pause.intent.action,machine,'pause',hash(spec),0);
  const put=(action:string,name:string,value:unknown,slot='act')=>{
    write(join(directory,action,slot,name),value);
    return {from:{run,action,slot},artifact:{name,sha256:hash(value),bytes:encoded(value).length}};
  };
  const save=(name:string,value:unknown)=>put(stage.intent.action,name,value);
  const writers=save('writers-123456789abcdef0.json',{version:1,strictness:'migration',unknown:0,boot,sessions:sessions.map(s=>({session:s.home.sessionId,terminalPid:55,terminalBirth:'pane',executable:'/node',leaf:'leaf',bytes:1,sha256:d})),brokers:[]});
  const external=save('external.json',{inventory:{entries:[],boot,core:{id:'core',socket:'/socket'}}});
  const roster=save('roster.json',{sessions,strictness:'migration',jobs:[],writers:writers.artifact,external:external.artifact,busy:[],turns:[]});
  const original=captureLegacyShim(loader),{bytes:_,...shim}=original;
  const proof=save('legacy-capability.json',{version:1,run,machine,cut:hash(cut),inventory:null,shim,wrapper:entries.find(e=>e.path==='scripts/release/legacy-wrapper.mjs')!.sha256,readiness:d,stage:external.artifact,
    release:{schema:15,archiveSha256:d,releaseSha256:d,readyAt:1000,pi:'1.2.3',lockSha256:d,build:fixtureBuild.join('\n')}});
  const inputs={roster,writers,external,proof,stage:save('proof.json',{}),pauseAction:from.action};
  const intent=log.journal[pause.revision-1].event;if(intent.kind!=='intent')throw Error('pause');intent.inputsSha256=hash(inputs);
  put(from.action,'inputs.json',inputs,'inputs');put(legacyAction,'inputs.json',{capability:proof},'inputs');
  const request=(step:'finish'|'resume',ordinal:number,input:unknown):Request=>({version:1,step,verb:step,run,parent:run,target:machine,action:actionId(run,machine,step,hash(spec),ordinal),
    nonce:id(456),revision:log.revision,role:'act',ordinal,intentAt:Date.now(),specSha256:hash(spec),workerSha256:workers[machine],inputsSha256:hash(input),input:{name:'spec.json',sha256:hash(spec),bytes:encoded(spec).length}});
  mkdirSync(join(directory,legacyAction,'act'),{mode:0o700});mkdirSync(join(directory,from.action,'act'),{mode:0o700});
  const origin={...from,action:legacyAction},saved=saveLegacyFence(site,origin,original);
  if(!unchanged)await installLegacyFence(site,origin,saved,async()=>{});
  const checkpoint=unchanged?{startedAt:Date.now(),generation:0,boot}:await localCheckpoint(site,from,2).close();
  const fence={...checkpoint,startedAt:checkpoint.startedAt-3000};
  write(join(directory,from.action,'act/site-fence.json'),{...fence,machine,run,action:from.action});
  const journal=put(from.action,'journal.json',{version:1,source:from,prior:external,generation:2});
  put(from.action,'site-inhibition.json',journal);
  const first={owners:[],at:fence.startedAt,coverage:d,brokers:[],children:[]};
  const authority={rosterSha256:sessionDigest(sessions),formerWritersSha256:hash({machine,stores:[],state:[],transcripts:[]}),snapshot:spec.snapshots![machine]};
  const binding=hash({run,machine,spec:hash(spec),worker:workers[machine],inputs,authority,route,shimAction:legacyAction,children:[]});
  const pauseLoaderExclusion={admissionGeneration:fence.generation,inertSha256:sha(inertNotice(run)),
    restartersSha256:hash({version:1,run,generation:2,prior:external.artifact.sha256})};
  const permit={machine,ref:put(from.action,'ledger-permit.json',{kind:'permit',pauseLoaderExclusion,strictness:'migration',fence,first,second:{...first,at:first.at+2000},journal,shim:{from:origin,artifact:saved},binding})};
  for(const row of log.journal){const e=row.event;if((e.kind==='permit'||e.kind==='proof' && e.role==='permit') && e.pin.machine===machine)e.pin=permit;}
  const helper=join(stageDir,helperFile);write(helper,Buffer.from('helper'));
  const delivery={machine,ref:save('delivery.json',{})};
  const documents:Record<string,unknown>={manifest,approval,scope,sessions,managers:{route,uid:process.getuid!(),platform:'linux',units:[{id:'spider-roam-supervisor-v0.service',unitFileState:'disabled',active:false}]},roots:{rootIdentities:observeApprovedRoots([root]),roots:[root],formerWriters:[],state:[],transcriptRoots:disposable?[]:[root]},
    installed:{treeSha256:workers[machine],packageDir:root,bundleSha256:d,handler:{nodeSha256:d}},delivery,health:[]};
  Object.assign(documents,{readiness:spec.stages![machine].receipt,staticInspection:{version:'1.2.3',nodeSha256:d},shim:{...shim,mode:'active'}});
  fake.snapshot={...structuredClone(documents),native:writeNativeFixture(root,nativeClosureRelPaths(local.platform,local.arch)),writers:{formerWritersSha256:authority.formerWritersSha256,pins:[]},managerInventory:documents.managers,rootIdentities:observeApprovedRoots([root]),roots:{roots:[root],formerWriters:[],state:[],transcriptRoots:disposable?[]:[root]},deployPolicySha256:scope.policy,activeBuild:fixtureBuild.join('\n'),activeCli:'/cli',activeSha256:d,loader,loaderSha256:shim.sha256,homes:sessions.map(s=>s.home),rosterSha256:sessionDigest(sessions),settingsSha256:settings[machine],policySha256:d,configSha256:d,jobs:[]} as unknown as SnapshotFacts;
  if(unchanged){
    const result=log.journal[pause.revision];
    if(result.event.kind!=='success')throw Error('pause');
    const effect={action:from.action,target:machine,step:'pause' as const};
    result.event=phase==='busy'?{...effect,kind:'failed',reason:'busy'}:{...effect,kind:'unpublished'};
    log.journal.length=log.revision=pause.revision+1;
    fake.jobs=[{label:'supervisor',mode:'supervisor',node:'/node',path:'/path',active:true,pid:10,birth:'prior',definitionSha256:d},
      {label:'idle',mode:'supervisor-v0',node:'/node',path:'',active:false,pid:null,birth:null,definitionSha256:d}];
    Object.assign(fake.snapshot,{priorGeneration:0,jobs:fake.jobs});
  }else if(phase!=='paused'){
    const parent=phase==='partial'?'':scenario.begin('prepare');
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
      if(phase==='failed'||phase==='early'||phase==='partial'||phase==='stopped'){
        delete documents.delivery;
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
      scenario.child(parent,hub,'pin:backup-a');scenario.child(parent,hub,'db:sync');
      for(const sample of [0,1])for(const m of all)scenario.child(parent,m,'db:streams',sample);
      for(const m of all)scenario.child(parent,m,'db:inventory',1);
      for(const m of all)scenario.child(parent,m,'db:backup-b');
      scenario.child(parent,hub,'pin:backup-b');for(const m of all)scenario.child(parent,m,'db:collect');
      const plan=scenario.proof('plan',hub,scenario.child(parent,hub,'db:plan'));
      scenario.add({kind:'finish',action:parent,pin:plan});
      }
      scenario.add({kind:'revoke-permits'});
      for(const m of all)scenario.begin('restore',m);
      const restore=replay().roots.find(r=>r.intent.target===machine)!;
      documents.launches=['resume','finish'].map((step,i)=>({root:restore.intent.action,request:request(step as 'resume'|'finish',90+i,{}),inputs:{}}));
      await savePause(root,{jobs:[],phase:'fenced',record:{version:1,run,machine,releaseSha256:d,rosterSha256:d,authoritySha256:cut.approval,loadersSha256:shim.sha256,
        inhibitionSha256:external.artifact.sha256,observedAt:fence.startedAt,expiresAt:fence.startedAt+120000,action:pause.nonce,preflight:'proof.json'}},null);
    }
  }
  const approved={spec,documents};write(join(retained,'approved.json'),approved);
  const doc=writerDocument({machine,specSha256:hash(spec),revision:log.revision,snapshot:authority.snapshot,rosterSha256:authority.rosterSha256,writers:fake.snapshot.writers});
  const body={approvedSha256:hash(approved),seq:0,prev:null,log,documents:{'writer-authority':doc}};
  const head=hash(body);write(join(retained,'log.json'),{...body,digest:head});
  const bindings={ports:()=>ports,triggers:{sample:die,setKeep:die,setTrigger:die},probe:{syncHelper:helper,exclusion:die},
    launch:{restart:{},syncRevoked:async()=>true,health:async()=>({machine,run,boot,backlog:0,connected:[]}),exited:die},barrier:die,
    preparation:()=>({preparation:{readInputs,readInventory:async()=>fake.inventory,backupPorts:{},settlement:{get deps(){throw Error('outside holder decision');}}},pins:{}})} as unknown as SiteBindings;
  const q=(verb:TrialRequest['verb']):TrialRequest=>({run,action:d,slot:'act',verb,inputsSha256:d});
  const handlers=boundJobSource(site,run,bindings).handlers;
  return {site,head,bindings,handlers,q,permit,from,replay,loader,directory,retained,documents,scope,scenario,approval,spec,write,ports};
}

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
it.each(['busy','unpublished'] as const)('confirms an unchanged %s pause without writing a revocation',async phase=>{
  const {site,handlers,from,head,q}=await fixture(phase);
  const check=()=>handlers.confirmNoChange(site,run,{head,action:from.action});
  const marker=artifactPath(site,run,from.action,'act','no-change.json');
  fake.birth='reused';await expect(check()).rejects.toThrow('trial-no-change-owner');fake.birth='prior';
  fake.lock=false;await expect(check()).rejects.toThrow('trial-no-change-owner');fake.lock=true;
  fake.crash=true;await expect(check()).rejects.toThrow('interrupted');expect(()=>readFileSync(marker)).toThrow();fake.crash=false;
  const first=await check();expect(await check()).toEqual(first);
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
  const source={machine:hub,ref:{from:{run,action:d,slot:`observe-${'9'.repeat(32)}`},artifact:{name:'delivery.json',sha256:d,bytes:1}}};
  const pin={machine,ref:{...source.ref,from:{run,action:hash('transfer'),slot:'in'}}};
  const bound={...state,producers:[...state.producers,source,pin],transfers:[{kind:'transfer' as const,parent:c.parent,source,pin}]};
  expect(()=>authority.requireDeliveryInputs(bound,site,c.parent,pin.ref,prior.ref)).not.toThrow();
  expect(()=>authority.requireDeliveryInputs(bound,site,c.parent,pin.ref,{...prior.ref,from:source.ref.from})).toThrow('trial-backup-origin');
  expect(()=>authority.requireDeliveryInputs(bound,site,c.parent,source.ref,prior.ref)).toThrow('trial-delivery-origin');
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
  const {handlers,site,q,head,replay}=await fixture('partial');
  const root=replay().roots.find(r=>r.intent.target===machine && r.intent.step==='restore')!.intent.action;
  await handlers.revoke(site,q('revoke'),{head});
  expect(await handlers.settle(site,q('settle'),{head,root})).toEqual({pending:0,syncRevoked:true,launchesRevoked:true});
});
it('drops only the absent owner whose exact identity has an authenticated stop',async()=>{
  const {site,write,replay,from}=await fixture('stopped'),state=replay();
  const platform=descriptors.ledgerPlatform(process.platform);
  const spy=vi.spyOn(descriptors,'ledgerPlatform').mockReturnValue({...platform,probe:async()=>null});
  onTestFinished(()=>spy.mockRestore());
  async function pins(birth:string){
    const frame={machine,specSha256:state.specSha256,revision:state.revision,inventory:d,pins:[{pid:42,uid:1,role:'owner',birth,boot:fake.boot,path:'/node',executable:d}]};
    const name='writer-authority.json';write(artifactPath(site,run,from.action,from.slot,name),frame);
    const enrollment=journalWriterEnrollment([site.root],async()=>({machine,ref:{from,artifact:{name,sha256:hash(frame),bytes:encoded(frame).length}}}));
    return enrollment.pins(state,site,fake.inventory);
  }
  await expect(pins('other')).rejects.toThrow();
  await expect(pins('prior')).resolves.toEqual([]);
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
it('runs the authenticated resume actor once and refuses a second use of its grant',async()=>{
  const {handlers,site,q,head,replay,loader}=await fixture('restore');
  chmodSync(join(site.root,'extensions'),0o755);
  const root=replay().roots.find(r=>r.intent.target===machine)!.intent.action;
  await handlers.revoke(site,q('revoke'),{head});
  await expect(handlers.settle(site,q('settle'),{head,root:d})).rejects.toThrow('trial-root-missing');
  expect(await handlers.settle(site,q('settle'),{head,root})).toEqual({pending:0,syncRevoked:true,launchesRevoked:true});
  const dispatch=()=>handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'resume'}});
  expect(await dispatch()).toMatchObject({machine,ref:{artifact:{name:'arm.json'}}});
  expect(await readAdmission(site.root)).toMatchObject({mode:'roster'});
  expect(readFileSync(loader,'utf8')).toBe('scripts/release/legacy-wrapper.mjs');
  await expect(dispatch()).rejects.toThrow('trial-launch-replayed');
  const verify=()=>handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'verify',launches:[]}});
  const proof=await verify();
  const finish=(pin:Pin)=>handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'finish',proof:pin}});
  await expect(finish({...proof,machine:hub})).rejects.toThrow('trial-finish-proof');
  expect(await finish(proof)).toMatchObject({machine,ref:{artifact:{name:'finish.json'}}});
  expect(await readAdmission(site.root)).toMatchObject({mode:'normal'});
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
  writeFileSync(bindings.probe.syncHelper,'foreign helper');
  await expect(physicalTrialGrant(site,run,head,bindings)).rejects.toThrow('trial-sync-helper');
});

it('refuses a helper when the installed native dependency no longer matches the approved policy',async()=>{
  const {site,head,bindings}=await fixture();
  const file=join(site.root,'node_modules/better-sqlite3/build/Release/better_sqlite3.node');
  mkdirSync(join(file,'..'),{recursive:true,mode:0o700});
  writeFileSync(file,'replaced',{mode:0o600});
  await expect(physicalTrialGrant(site,run,head,bindings)).rejects.toThrow('snapshot-native');
});

it('passes only the retained disposable prefixes to the list and inventory walks',async()=>{
  const {site,head,bindings,write}=await fixture('paused',true);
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
