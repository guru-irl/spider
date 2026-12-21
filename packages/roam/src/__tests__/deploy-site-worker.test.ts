import {join} from 'node:path';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync,symlinkSync,unlinkSync} from 'node:fs';
import {expect,it,onTestFinished,vi} from 'vitest';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {driveTrial,type TrialOwnerIO} from '../deploy-trial-compose';
import {fixtureBuild} from './deploy-fakes';
import {trialJournal} from './deploy-ledger-journal-fixture';
import {actionId,artifactPath,canonicalJson,type Site,type Request} from '../deploy-wire';
import {replayMigration,type MigrationSpec,type MigrationPorts,type Pin} from '../fleet-migration';
import {workerPins} from '../fleet-record';
import {captureLegacyShim,saveLegacyFence,installLegacyFence} from '../deploy-legacy-shim';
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
vi.mock('../deploy-ledger-writers',async original=>({...await original<typeof import('../deploy-ledger-writers')>(),observeLedgerWriters:async()=>fake.scan}));
vi.mock('../deploy-ledger-restarters',async original=>({...await original<typeof import('../deploy-ledger-restarters')>(),checkLedgerInhibition:async()=>fake.missingRestarters?undefined:{strictness:'migration',ok:!fake.blocked}}));
vi.mock('../maintenance-jobs',async original=>({...await original<typeof import('../maintenance-jobs')>(),createDeployManagerPorts:()=>({platform:'linux'}),createManagerJobs:()=>({observeJobs:async()=>fake.jobs})}));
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
async function fixture(phase:'paused'|'settle'|'restore'|'busy'|'unpublished'|'failed'|'early'='paused'){
  const root=mkdtempSync(join(realpathSync(process.env.SPIDER_GLOBAL_ROOT!), 'site-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const site:Site={root,runDir:join(root,'roam/deploy/runs'),agentDir:root,machine,role:'box'};
  const directory=join(site.runDir,run),retained=join(directory,'site'),loader=join(root,'shim.ts');
  const write=(path:string,value:unknown)=>{mkdirSync(join(path,'..'),{recursive:true,mode:0o700});writeFileSync(path,Buffer.isBuffer(value)?value:encoded(value),{mode:0o600});};
  write(join(root,'roam/config.json'),{});write(join(root,'settings.json'),{});write(loader,Buffer.from('original'));
  const boot=await localBootId();if(!boot)throw Error('boot');fake.boot=boot;fake.blocked=false;fake.missingRestarters=false;fake.jobs=[];fake.crash=false;fake.birth='prior';fake.lock=true;
  fake.scan={boot,uid:1,jobs:[],busy:[],details:[],auxiliaries:[],holders:[],unknown:0,absent:[],rows:[],brokers:[],coverage:d};
  fake.inventory={sources:{machine,globalRoot:root},digest:d,stores:[],state:[],replyBytes:1} as unknown as Inventory;
  const stageDir=join(root,'roam/deploy/staged',d,'package');
  const entries=['dist/roam/legacy-binding.mjs','scripts/release/legacy-wrapper.mjs'].map(path=>{
    write(join(stageDir,path),Buffer.from(path));return {path,size:path.length,sha256:sha(path),exec:false};
  });
  const manifest=canonicalJson({version:1,schema:15,archiveSha256:d,releaseSha256:d,readyAt:1000,pi:'1.2.3',lockSha256:d,entries,build:fixtureBuild.join('\n')});
  const approval={version:1,attempt:run,archiveSha256:d,manifestSha256:sha(manifest),platformsSha256:d,hub,controller:id(99),peers:all.slice(1).map(uuid=>({uuid,core:'core'}))};
  const workers=map(m=>sha(m)),settings=map(()=>hash({})),window={start:1000,end:Number.MAX_SAFE_INTEGER};
  const scope={cohort:all.map(id=>({id,core:'core'})),limits:map(()=>({partBytes:1024,planBytes:1024})),old:workers,release:d,policy:d,helper:sha('helper'),window};
  const cut={id:'ledger-v15' as const,mode:'trial' as const,attempt:run,approval:hash(approval),scope:hash(scope),release:d,old:workers,policy:d,helper:scope.helper,window,environment:'isolated' as const};
  const unchanged=phase==='busy'||phase==='unpublished';
  const sessions=unchanged?[{home:{machine,sessionId:id(45),owner:{pid:42,birth:'prior'},epoch:1,role:'ordinary' as const,build:'old'},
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
  if(phase==='paused'||unchanged) scenario.pause();else scenario.stop();
  const replay=()=>replayMigration(log,spec,ports);
  const [,stage,pause]=replay().targets[7].history;
  const from={run,action:pause.intent.action,slot:'act'},legacyAction=actionId(pause.intent.action,machine,'pause',hash(spec),0);
  const put=(action:string,name:string,value:unknown,slot='act')=>{
    write(join(directory,action,slot,name),value);
    return {from:{run,action,slot},artifact:{name,sha256:hash(value),bytes:encoded(value).length}};
  };
  const save=(name:string,value:unknown)=>put(stage.intent.action,name,value);
  const writers=save('writers-123456789abcdef0.json',{version:1,strictness:'migration',unknown:0,boot,sessions:[],brokers:[]});
  const external=save('external.json',{inventory:{entries:[],boot,core:{id:'core',socket:'/socket'}}});
  const roster=save('roster.json',{sessions:[],strictness:'migration',jobs:[],writers:writers.artifact,external:external.artifact,busy:[],turns:[]});
  const original=captureLegacyShim(loader),{bytes:_,...shim}=original;
  const proof=save('legacy-capability.json',{version:1,run,machine,cut:hash(cut),inventory:null,shim,wrapper:entries[1].sha256,newShim:d,stage:external.artifact,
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
  const permit={machine,ref:put(from.action,'ledger-permit.json',{kind:'permit',strictness:'migration',fence,first,second:{...first,at:first.at+2000},journal,shim:{from:origin,artifact:saved},binding})};
  for(const row of log.journal){const e=row.event;if((e.kind==='permit'||e.kind==='proof' && e.role==='permit') && e.pin.machine===machine)e.pin=permit;}
  const helper=join(root,'helper');write(helper,Buffer.from('helper'));
  const delivery={machine,ref:save('delivery.json',{})};
  const documents:Record<string,unknown>={manifest,approval,scope,sessions,managers:{route},roots:{roots:[root],formerWriters:[],state:[],transcriptRoots:[root]},
    installed:{treeSha256:workers[machine],packageDir:root,bundleSha256:d,handler:{nodeSha256:d}},delivery,health:[]};
  Object.assign(documents,{readiness:{inspection:d},shim:{...shim,mode:'active'}});
  fake.snapshot={...structuredClone(documents),deployPolicySha256:scope.policy,activeBuild:fixtureBuild.join('\n'),activeCli:'/cli',activeSha256:d,loader,loaderSha256:shim.sha256,homes:sessions.map(s=>s.home),rosterSha256:sessionDigest(sessions),settingsSha256:settings[machine],policySha256:d,configSha256:d,jobs:[]} as unknown as SnapshotFacts;
  if(unchanged){
    const result=log.journal[pause.revision];
    if(result.event.kind!=='success')throw Error('pause');
    const effect={action:from.action,target:machine,step:'pause' as const};
    result.event=phase==='busy'?{...effect,kind:'failed',reason:'busy'}:{...effect,kind:'unpublished'};
    log.journal.length=log.revision=pause.revision+1;
    fake.jobs=[{label:'supervisor',mode:'supervisor',node:'/node',path:'/path',active:true,pid:10,birth:'prior',definitionSha256:d}];
    Object.assign(fake.snapshot,{priorGeneration:0,jobs:fake.jobs});
  }else if(phase!=='paused'){
    const parent=scenario.begin('prepare');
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
      if(phase==='failed'||phase==='early'){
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
  const body={approvedSha256:hash(approved),seq:0,prev:null,log,documents:{}};
  const head=hash(body);write(join(retained,'log.json'),{...body,digest:head});
  const bindings={former:async()=>({machine,stores:[],state:[],transcripts:[]}),ports:()=>ports,triggers:{sample:die,setKeep:die,setTrigger:die},probe:{reached:async(nonce:string)=>({nonce,machine,schema:14,helper}),inspect:die,exclusion:die},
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
  await expect(physicalTrialGrant(site,run,head,{...bindings,former:undefined} as unknown as SiteBindings)).rejects.toThrow('trial-former-writers-unavailable');
});
it('opens the retained grant without opening the catalog before the list child',async()=>{
  const open=vi.spyOn(diagnostic,'openDiagnosticSnapshot').mockImplementation(()=>{throw Error('catalog-before-list');});
  try {
    const {site,bindings}=await fixture('settle');
    const source=boundJobSource(site,run,bindings);
    const grant=await source.trial(site,run);
    expect(grant.approved.run).toBe(run);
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
    await expect(provider.act(site,q)).rejects.toThrow('trial-scoped-settlement-unavailable');
    expect(fake.scans).toBe(0);expect(readFileSync(file+'-wal')).toHaveLength(0);
  });
});
it.each(['failed','early'] as const)('restores a stopped site before planning after %s',async phase=>{
  const {handlers,site,q,head,replay}=await fixture(phase);
  const state=replay(),root=state.roots.find(r=>r.intent.target===machine && r.intent.step==='restore')!.intent.action;
  expect(state.progress.plan).toBeNull();
  await handlers.revoke(site,q('revoke'),{head});
  expect(await handlers.settle(site,q('settle'),{head,root})).toEqual({pending:0,syncRevoked:true,launchesRevoked:true});
  const arm=await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'resume'}});
  expect(arm.ref.artifact.name).toBe('arm.json');
  const proof=await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'verify',launches:[]}});
  await handlers.dispatch(site,q('dispatch'),{head,root,operation:{step:'finish',proof}});
  expect(await readAdmission(site.root)).toMatchObject({mode:'normal'});
});
it('runs the authenticated resume actor once and refuses a second use of its grant',async()=>{
  const {handlers,site,q,head,replay,loader}=await fixture('restore');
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
