import { piSessionId } from "./deploy-session-fixture";
import {nativeFixture} from './deploy-native-fixture';
import {helperPins} from './deploy-helper-fixture';
import {idleRestarters} from './deploy-restarter-fixture';
import * as composition from '../deploy-compose';
import type {ScanFault} from './deploy-conversion-join-fixture';
import {exerciseApplyJoin,preparedJournal} from './deploy-apply-join-fixture';
import {installHubJoin,hubOwner,installedOwner,type HubJoin} from '../deploy-hub-install';
import {decisionFiles,verifyDecision,waitingForPlan} from '../deploy-apply-decision';
import {createCutDecision,encodePlanAnswer,fileCutDecisionPorts} from '../deploy-cut-decision';
import {evidenceDigest} from '@spider/db-core/roam/upgrade-evidence';
import {applyJournal} from '../deploy-ledger-conversion';
import {createLedgerApply,type ApplyPorts,type Driver} from '../deploy-ledger-apply';
import {ForwardOnly} from '../deploy-ledger-intent';
import type {CheckedFile} from '@spider/db-core/roam/upgrade-contracts';
import {deployFakes} from './deploy-fakes';
import {trialInputDocument} from '../deploy-hub-install';
import {bindJournalPreparation} from '../deploy-ledger-journal-bindings';
import {prepareLedger} from '../deploy-ledger-prepare';
import {parseScopeDocument} from '../deploy-cut-approval';
import {recordIO} from '../fleet-record';
import {migrationJournal} from '../fleet-migration';
import {driverJournal} from '../fleet-driver-journal';
import {snapshotDocuments} from '../deploy-hub-enrollment';
import type {SnapshotFacts} from '../deploy-snapshot';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {expect,onTestFinished,test,vi} from 'vitest';
import {runDeploy} from '../deploy-cli';
import {planCommand,launchDeploy,checkLaunch,ownerOperation} from '../deploy-owner';
import {saveDeployApproval,retainedRunCut,useDeployApproval} from '../deploy-approve';
import {describeCutScope,type Scope} from '../deploy-cut-approval';
import {snapshotTrial,driveTrial} from '../deploy-trial-compose';
import {type OwnerDeployment} from '../deploy-compose';
import {canonicalJson,type Site} from '../deploy-wire';
import {workerPins} from '../fleet-record';
import {replayMigration,type MigrationPorts,type Pin} from '../fleet-migration';
import {ChildPending,observeChild} from '../fleet-driver-journal';
import * as driver from '../deploy-driver';
import {trialJournal} from './deploy-ledger-journal-fixture';
import {fixtureBuild} from './deploy-fakes';

const os=vi.hoisted(()=>({late:false,running:false,peerHomes:false,entry:'',socket:'',steps:[] as string[],facts:(_machine:string):object=>({}),start:async()=>{},inputs:new Map<string,Buffer>()}));
vi.mock('../../../subagents/src/process-identity',async orig=>({...await orig<typeof import('../../../subagents/src/process-identity')>(),processStartTime:(pid:number)=>pid===process.pid || pid===2147483600?'synthetic':null}));
vi.mock('../package-layout',()=>({roamingCliEntry:()=>os.entry}));
vi.mock('../service-manager',()=>({launchctlBinary:()=>'/fake-manager'}));
vi.mock('../host-config',()=>({loadHerdrConfig:(root:string)=>({agentDirectory:root,core:{binary:'/fake-core'}})}));
vi.mock('@spider/herdr/client/hc',async orig=>({...await orig<typeof import('@spider/herdr/client/hc')>(),observeCoreIdentity:async()=>{if(os.late)throw Error('core deadline');return {coreId:'local'};}}));
vi.mock('@spider/herdr/client/parse',async orig=>({...await orig<typeof import('@spider/herdr/client/parse')>(),selectedSocket:()=>os.socket}));
vi.mock('node:child_process',async orig=>{
  const actual=await orig<typeof import('node:child_process')>();
  const execFile=Object.assign(()=>{throw Error('unexpected process');},{[Symbol.for('nodejs.util.promisify.custom')]:async (file:string,args:string[])=>{
    if(file!=='/fake-manager')throw Error('unexpected manager');
    if(args[0]==='bootstrap')await os.start();
    else if(args[0]==='print' && os.steps.includes('trial-start'))return {stdout:`${args[1]} = { state = running pid = ${process.pid} }`,stderr:''};
    else if(args[0]==='print')return {stdout:`${args[1]} = {\n state = ${os.running?'running\n pid = 2147483600':'exited'}\n}`,stderr:''};
    else if(args[0]!=='bootout')throw Error('unexpected operation');
    return {stdout:'',stderr:''};
  }});
  return {...actual,execFile,execFileSync:(file:string,args:string[],options:object)=>{
    if (file===process.execPath && args[0]==='-e' && (args[2]==='2147483600' || args[2]===String(process.pid)))return 'synthetic';
    return actual.execFileSync(file,args,options);
  }};
});
vi.mock('../deploy-hub-evidence',async orig=>({...await orig<typeof import('../deploy-hub-evidence')>(),confirmedMarkers:()=> (_spec:unknown,{sites}:{sites:{machine:string}[]})=>sites.map(s=>s.machine),
  retainedEvidence:()=>({verify:()=>true,read:(pin:Pin)=>os.inputs.get(pin.ref.artifact.sha256)})}));
vi.mock('../deploy-hub-stage',()=>({stageSite:async (_r:string,_o:unknown,m:string)=>{os.steps.push('stage');return {ref:stage(m)};},
  checkedSiteStage:async (_r:string,_o:unknown,m:string)=>({ref:stage(m),generation:2})}));
vi.mock('../deploy-route',async orig=>({...await orig<typeof import('../deploy-route')>(),snapshotSite:async()=>{os.steps.push('snapshot');},
  snapshotInputs:async()=>({snapshots:map(m=>({from:{run,action:'snapshot',slot:slot(m)},artifact:artifact('snapshot.json')})),
    facts:map(m=>{
      const homes=m===hub?[{machine:hub,sessionId:controller,owner:{pid:1,birth:'one'},epoch:1,role:'controller',build:'old'}]:os.peerHomes?[{machine:m,sessionId:piSessionId(20+machines.indexOf(m)),owner:{pid:2,birth:'prior'},epoch:1,role:'ordinary',build:'old'}]:[];
      const sessions=homes.map(home=>({home,core:'local',kind:'managed',launcher:'herdr-pane',uid:501,createdAt:1,boot:'test',terminal:'t',cwd:'/fixture',file:'/fixture/a',provider:'test',model:'test',thinking:'off'}));
      const sha=hash(m),identity={uid:501,boot:'test',path:'/fixture/node',executable:sha,argvSha256:sha};
      const writers={formerWritersSha256:sha,pins:[...homes.map(h=>({...identity,role:'owner',...h.owner})),{...identity,role:'service',pid:12,birth:'linux:123'}]};
      return {...os.facts(m),restarters:idleRestarters(),writers,rosterSha256:hash(sessions),settingsSha256:hash(m),homes,sessions};
    })})}));
const id=(i:number)=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
const machines=Array.from({length:8},(_,i)=>id(i+1)),hub=machines[0],run=id(10),controller=piSessionId(1);
const hash=(v:unknown)=>createHash('sha256').update(canonicalJson(v)).digest('hex');
const map=<T>(f:(m:string)=>T)=>Object.fromEntries(machines.map(m=>[m,f(m)]));
const slot=(m:string)=>`observe-${hash(m).slice(0,32)}`;
const artifact=(name:string)=>({name,sha256:hash(name),bytes:1});
const stage=(m:string)=>({from:{run,action:'stage',slot:slot(m)},artifact:artifact('stage.json'),receipt:artifact('receipt.json')});

installHubJoin({
  async ready(){os.steps.push('ready');},site(){throw Error('unexpected site');},async currentDocuments(){return {};},
  async plugin(_owner,trial){
    const state=await trial.record.read();
    expect(state.outcome).toBe('active');expect(state.revision).toBe(0);
    os.steps.push('trial-start');throw Error('end-synthetic-trial');
  },
});

async function setupLaunch(){
  os.late=false;os.peerHomes=false;os.running=false;os.steps.length=0;os.inputs.clear();
  os.facts=()=>({});
  const checkout=realpathSync(mkdtempSync(join(tmpdir(),'j-'))),root=join(checkout,'.spider','scratch','global'),base=join(root,'roam/deploy'),dir=join(base,'runs',run);
  const server=createServer();
  onTestFinished(async()=>{vi.restoreAllMocks();vi.unstubAllEnvs();if(server.listening)await new Promise<void>(ok=>server.close(()=>ok()));rmSync(checkout,{recursive:true,force:true});});
  const put=(path:string,value:unknown)=>{mkdirSync(dirname(path),{mode:0o700,recursive:true});writeFileSync(path,canonicalJson(value),{mode:0o600,flag:'wx'});};
  vi.stubEnv('SPIDER_TEST_FIXTURE_CHECKOUT',checkout);
  for(const name of ['LAUNCHCTL','SYSTEMCTL']){
    const file=join(checkout,'.spider','scratch',name);mkdirSync(dirname(file),{recursive:true,mode:0o700});
    writeFileSync(file,'fixture',{mode:0o700});vi.stubEnv(`SPIDER_TEST_ROAM_${name}`,file);
  }
  os.socket=join(checkout,'s');os.entry=join(root,'pkg/dist/roam/cli.mjs');
  await new Promise<void>((ok,fail)=>{server.once('error',fail);server.listen(os.socket,ok);});
  vi.stubEnv('HC_TERMINAL_SOCKET',undefined);
  put(os.entry,'fixture');put(join(root,'pkg/package.json'),{name:'fixture'});
  put(join(root,'roam/machine.json'),{machineId:hub});put(join(root,'roam/config.json'),{enabled:true,role:'hub',machineId:hub,hubMachineId:hub,coreUnit:'fixture.service'});
  const peers=machines.slice(1).map((uuid,i)=>({uuid,core:`core-${i}`})),cohort=['a','b','c','d','e','f','g','h'];
  const sha=evidenceDigest('archive'),window={start:0,end:Number.MAX_SAFE_INTEGER};
  return {checkout,root,base,dir,put,peers,cohort,sha,window};
}

async function approvedLaunch(end=Number.MAX_SAFE_INTEGER){
  const {root,base,dir,put,peers,cohort,sha}=await setupLaunch(),window={start:0,end};
  const scope:Scope={machines:[{uuid:hub,core:'local'},...peers].map(({uuid:id,core})=>({id,core,build:hash(id)})),controller,router:piSessionId(2),command:sha,successor:null,
    helperManifestSha256:sha,helper:helperPins(machines,sha,'/fixture/node'),policy:sha,release:sha,environment:'isolated',limits:map(()=>({partBytes:1000,planBytes:2000}))};
  const {scopeSha256,contextSha256,environment}=describeCutScope(scope,window),migration={window,scopeSha256,contextSha256,environment,mode:'trial' as const};
  put(join(base,'cut-inputs',`${scopeSha256}.json`),scope);
  const input={archiveSha256:sha,manifestSha256:sha,releaseSha256:sha,platformsSha256:sha,hub,controller,peers,cohort,operation:'trial' as const,migration};
  const approval=await saveDeployApproval(root,input,()=>run);
  const release={archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join('\n'),pi:'1.2.3',lockSha256:sha,readyAt:1,schema:15};
  const used=join(base,'approval-attempts',`${run}.json`);
  const failure=join(base,'approval-attempts',`${run}.launch-failed.json`);
  const approve=(attempt:string)=>saveDeployApproval(root,input,()=>attempt);
  const start=(a=approval)=>useDeployApproval(root,a,release,'trial',cohort,spent=>launchDeploy(root,{approval:a,release},spent),migration,async()=>{});
  return {root,base,dir,put,cohort,migration,approval,release,used,failure,approve,start};
}

test('a late core answer retires only the failed launch and a fresh UUID launches the same release',async()=>{
  const {root,base,put,approval,release,used,failure,approve,start}=await approvedLaunch();
  await checkLaunch(root,{approval,release});
  os.late=true;
  await expect(start()).rejects.toThrow('route-unavailable');
  os.late=false;
  expect(existsSync(join(base,'active.json'))).toBe(false);
  const original=readFileSync(used,'utf8'),spent=hash(JSON.parse(original));
  expect(JSON.parse(readFileSync(failure,'utf8'))).toEqual({version:1,outcome:'launch-failed',attempt:run,spentSha256:spent,reason:'route-unavailable'});
  await expect(approve(run)).rejects.toThrow('approval-attempt-used');
  await expect(start()).rejects.toThrow('approval-consumed');
  await expect(launchDeploy(root,{approval,release},spent)).rejects.toThrow('approval-consumed');
  const fresh=await approve(id(98));
  await expect(start()).rejects.toThrow('approval-changed');
  let starts=0;
  os.start=async()=>{
    starts++;
    const active=JSON.parse(readFileSync(join(base,'active.json'),'utf8'));
    put(join(base,'runs',fresh.attempt,'owner.json'),{version:1,run:fresh.attempt,launch:active.launch,pid:2147483600,birth:'synthetic'});
    os.running=true;
  };
  expect((await start(fresh)).run).toBe(id(98));
  expect(starts).toBe(1);expect(readFileSync(used,'utf8')).toBe(original);
},30000);

test('a named route failure after spend permits only a new attempt for the same release',async()=>{
  const {root,approval,cohort,release,migration,failure,approve}=await approvedLaunch();
  await expect(useDeployApproval(root,approval,release,'trial',cohort,async()=>{throw Error('route-unavailable');},migration,async()=>{})).rejects.toThrow('route-unavailable');
  expect(JSON.parse(readFileSync(failure,'utf8'))).toMatchObject({outcome:'launch-failed',attempt:run,reason:'route-unavailable'});
  expect((await approve(id(98))).attempt).toBe(id(98));
},30000);

test('an acknowledged owner crash cannot be retired as a launch failure',async()=>{
  const {dir,base,put,approve,start,failure}=await approvedLaunch();
  os.start=async()=>{
    const active=JSON.parse(readFileSync(join(base,'active.json'),'utf8'));
    put(join(dir,'owner.json'),{version:1,run,launch:active.launch,pid:2147483600,birth:'synthetic'});
    throw Error('route-unavailable');
  };
  await expect(start()).rejects.toThrow('route-unavailable');
  expect(existsSync(failure)).toBe(false);
  await expect(approve(id(99))).rejects.toThrow();
  expect(existsSync(join(dir,'owner.json'))).toBe(true);
},30000);

test.each(['owner.json','fleet.json','spec.json','unknown','active.json','unclassified'])('ambiguous prelaunch evidence blocks another approval: %s',async kind=>{
  const {root,dir,put,approval,cohort,migration,release,approve,failure}=await approvedLaunch();
  const launch=async()=>{
    if(kind!=='unclassified')put(join(kind==='active.json'?join(root,'roam/deploy'):dir,kind),{});
    throw Error(kind==='unclassified'?'not a named failure':'route-unavailable');
  };
  await expect(useDeployApproval(root,approval,release,'trial',cohort,launch,migration,async()=>{})).rejects.toThrow();
  expect(existsSync(failure)).toBe(false);
  await expect(approve(id(98))).rejects.toThrow();
},30000);

test('terminal launch evidence cannot authorize retirement after a late acknowledgement or a changed marker',async()=>{
  const {dir,put,start,approve,failure}=await approvedLaunch();
  os.late=true;
  await expect(start()).rejects.toThrow('route-unavailable');
  const data=readFileSync(failure,'utf8');
  writeFileSync(failure,canonicalJson({...JSON.parse(data),spentSha256:hash('other')}));
  await expect(approve(id(98))).rejects.toThrow();
  writeFileSync(failure,data);put(join(dir,'owner.json'),{run});
  await expect(approve(id(98))).rejects.toThrow();
},30000);

test.each([12_000,59_000,60_000])('does not spend a window with only %i ms left at owner startup',async remaining=>{
  const {root,cohort,migration,approval,release,used,failure}=await approvedLaunch(Date.now()+120_000);
  const launch=vi.fn(async()=>true);
  await expect(useDeployApproval(root,approval,release,'trial',cohort,launch,migration,async()=>{
    vi.spyOn(Date,'now').mockReturnValue(migration.window.end-remaining);
  })).rejects.toThrow('approval-window');
  expect(launch).not.toHaveBeenCalled();expect(existsSync(used)).toBe(false);expect(existsSync(failure)).toBe(false);
},30000);

test('spends with exactly 61 seconds left at owner startup',async()=>{
  const {root,cohort,migration,approval,release,used,failure}=await approvedLaunch(Date.now()+120_000);
  const launch=vi.fn(async()=>true);
  await expect(useDeployApproval(root,approval,release,'trial',cohort,launch,migration,async()=>{
    vi.spyOn(Date,'now').mockReturnValue(migration.window.end-61_000);
  })).resolves.toBe(true);
  expect(launch).toHaveBeenCalledTimes(1);expect(existsSync(used)).toBe(true);expect(existsSync(failure)).toBe(false);
});

test('the owner acknowledges under the launcher lock and a racing launcher cannot spend twice',async()=>{
  const {root,base,dir,put,cohort,approval,release,migration,used}=await approvedLaunch();
  let starts=0,ack='',racer:Promise<string>|undefined;
  const launch=()=>useDeployApproval(root,approval,release,'trial',cohort,spent=>launchDeploy(root,{approval,release},spent),migration,async()=>{});
  os.start=async()=>{
    starts++;
    if(starts!==1)throw Error('unexpected duplicate owner');
    racer=launch().then(()=> 'accepted',(e:Error)=>e.message);
    const active=JSON.parse(readFileSync(join(base,'active.json'),'utf8'));
    ack=readFileSync(used,'utf8');
    expect(active.spentSha256).toBe(hash(JSON.parse(ack)));
    expect(await ownerOperation(root,run)).toBe('trial');
    put(join(dir,'owner.json'),{version:1,run,launch:active.launch,pid:2147483600,birth:'synthetic'});os.running=true;
  };
  expect((await launch()).run).toBe(run);
  expect(await racer).toBe('approval-consumed');expect(starts).toBe(1);
  expect(readFileSync(used,'utf8')).toBe(ack);
  writeFileSync(used,canonicalJson({...JSON.parse(ack),attempt:id(99)}));
  await expect(ownerOperation(root,run)).rejects.toThrow();
},30000);

function writeEnrollmentPolicy({root,base,put,peers,sha}:Awaited<ReturnType<typeof setupLaunch>>,quiesce=false) {
  const roots={approved:[root],transcripts:[root],formerWriters:[],state:[]};
  const core=(m:string)=>m===hub?'local':peers.find(p=>p.uuid===m)!.core;
  const label=(m:string)=>m===hub?'com.spider.roam.hub-v0':'spider-roam-supervisor-v0.service';
  const probe={session:controller,command:{path:'/fixture/idle',argv:[],sha256:sha},timeoutMs:5000,deferMs:1,maxDefers:0};
  const policy={v:2 as const,machines:map(m=>({...(quiesce && m===hub?{quiesce:[probe]}:{}),
    platform:m===hub?'darwin':'linux',arch:m===hub?'arm64':'x64',native:nativeFixture(m===hub),nodePath:'/fixture/node',restarters:idleRestarters(),reserveBytes:10,roots,shim:{path:'/loader',sha256:sha},
    managers:[{kind:m===hub?'launchd':'systemd',id:label(m),owner:501,route:{coreId:core(m),socket:os.socket}}]}))};
  put(join(base,'cut-inputs',`${hash(policy)}.json`),policy);
  return {policy,roots,core,label,probe};
}

test('refuses hub enrollment when the stop order omits an approved quiesce owner',()=>launchScenario('quiesce'));
test.for(['start','missing','mismatch','restore','complete'])('launch through the enrolled owner: %s',async scenario=>launchScenario(scenario));
test.each(['success','failed'] as const)('launch and recover a pending %s child before a plan',async outcome=>launchScenario('restore',outcome));

async function launchScenario(scenario:string,outcome?:'success'|'failed'){
  const setup=await setupLaunch();
  const {checkout,root,base,dir,put,peers,cohort,sha,window}=setup;
  const {policy,roots,core,label,probe}=writeEnrollmentPolicy(setup,scenario==='quiesce');
  const scope:Scope={machines:[{uuid:hub,core:'local'},...peers].map(({uuid:id,core})=>({id,core,build:hash(id)})),controller,router:piSessionId(2),command:sha,successor:null,
    helperManifestSha256:'a'.repeat(64),helper:helperPins(machines,sha,'/fixture/node'),policy:hash(policy),release:sha,environment:'isolated',limits:map(()=>({partBytes:1000,planBytes:2000}))};
  const {scopeSha256,contextSha256,environment}=describeCutScope(scope,window),migration={window,scopeSha256,contextSha256,environment,mode:'trial' as const};
  const source=join(root,'scope.json'),file=join(root,'bundle.tgz');put(source,scope);
  const flags=['--scope-sha256',scopeSha256,'--context-sha256',contextSha256,'--environment',environment,'--window-start','0','--window-end',String(window.end)];
  let approval!:Awaited<ReturnType<typeof saveDeployApproval>>;
  expect(await runDeploy(root,['--approve',file,'--decision','D1','--migration','ledger-v15','--mode','trial','--scope',source,...flags],{out:()=>{},err:()=>{}},{
    async approveRelease(_file,_root,_io,opts){
      expect(opts.migration).toEqual(migration);
      approval=await saveDeployApproval(root,{archiveSha256:sha,manifestSha256:sha,releaseSha256:sha,platformsSha256:sha,hub,controller,peers,cohort,operation:'trial',migration:opts.migration},()=>run);
      return approval;
    },
  })).toBe(0);
  const release={archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join('\n'),pi:'1.2.3',lockSha256:sha,readyAt:1,schema:15};
  let launches=0,effects=0;
  let checkOrder:()=>void=()=>{throw Error('missing enrollment');};
  os.start=async()=>{
    vi.spyOn(recordIO,'sample').mockResolvedValue({at:1500,mono:1500,up:1500,boot:id(100)});
    launches++;
    expect(existsSync(join(base,'approval-attempts',`${run}.json`))).toBe(true);
    const active=JSON.parse(readFileSync(join(base,'active.json'),'utf8'));
    put(join(dir,'owner.json'),{version:1,run,launch:active.launch,pid:process.pid,birth:'synthetic'});
    const retained=retainedRunCut(root,approval);
    const site:Site={machine:hub,role:'hub',root,agentDir:root,runDir:join(base,'runs')};
    const index={platforms:[{os:'darwin',arch:'arm64'},{os:'linux',arch:'x64'}].map(platform=>({...platform,node:'22.19.0',nodeSha256:sha,abi:'127'}))};
    const owner={approval,retained,release,index,pins:workerPins(run,map(hash)),sites:new Map(machines.map(m=>[m,{core:core(m),route:m===hub?null:{},
      ctx:{site:{...site,machine:m,role:m===hub?'hub':'box'},local:{},stage:{manifest:{from:workerPins(run,map(hash)).bootstrap[m],artifact:artifact('tree.json')},node:{path:'/fixture/node',sha256:sha},workerSha256:hash(m),archiveSha256:sha}}}]))} as unknown as OwnerDeployment;
    const entry='/fixture/pkg/dist/roam/cli.mjs';
    os.facts=m=>{
      const bad=m===machines.at(-1),route=policy.machines[m].managers[0].route;
      return {managerInventory:{platform:m===hub?'darwin':'linux',uid:501,route,listed:[label(m)],
        units:[{id:label(m),loaded:true,active:true,pid:12,fragment:'/fixture/unit',unitFileState:m===hub?'loaded':'enabled'}]},
        roots:{roots:roots.approved,transcriptRoots:roots.transcripts,formerWriters:[],state:[]},rootIdentities:[{path:root,dev:'1',ino:'2'}],
        installed:{packageDir:'/fixture/pkg',treeSha256:bad && scenario==='mismatch'?sha:hash(m),archiveSha256:sha,bundleSha256:sha,publishedSha256:sha,
          handler:{node:'/fixture/node',entry,nodeSha256:sha,entrySha256:sha}},
        staticInspection:bad && scenario==='missing'?undefined:{version:'1.2.3',entry,entrySha256:sha,node:'/fixture/node',nodeSha256:sha,
          nodeVersion:'v22.19.0',exit:0,stdoutSha256:createHash('sha256').update('v22.19.0\n').digest('hex')},
        shim:{mode:'active',path:'/loader',dev:'1',ino:'2',fileMode:384,sha256:sha},loader:'/loader',loaderSha256:sha,
        activeBuild:release.build,activeCli:entry,activeSha256:sha,configSha256:sha,policySha256:sha,deployPolicySha256:hash(policy),
        freeBytes:100,safetyBytes:10,priorGeneration:0,detachedPath:'/fixture',jobs:[{mode:m===hub?'hub-v0':'supervisor-v0',label:label(m),definitionSha256:sha,node:'/fixture/node',path:'/bin',active:true,pid:12,birth:'linux:123'}]};
    };
    if(scenario==='quiesce'){
      const header=await snapshotTrial(root,owner);
      os.steps.push('trial-start');
      checkOrder=()=>{
        expect(header.spec.quiesceFirst).toEqual([probe.session]);
        expect(()=>snapshotDocuments(root,owner,header,async()=>({}))).not.toThrow();
        const omitted={...header,spec:{...header.spec,quiesceFirst:[]}};
        expect(()=>snapshotDocuments(root,owner,omitted,async()=>({}))).toThrow('trial-enrollment-quiesce');
      };
      return;
    }
    if(scenario!=='restore' && scenario!=='complete'){
      vi.spyOn(composition,'openDeployment').mockResolvedValue(owner);
      const work=driveTrial(root,run,dir,installedOwner(root).trial!);
      if(scenario==='start')await work.catch(error=>{if(error.message!=='end-synthetic-trial')throw error;});
      else await work;
      return;
    }
    const header=await snapshotTrial(root,owner),{spec}=header,f=header.facts![hub],managers=f.managerInventory;
    const documents=(facts:SnapshotFacts)=>snapshotDocuments(root,owner,{...header,facts:{...header.facts,[hub]:facts}},async()=>({}));
    const ports:MigrationPorts={actionId:(parent,machine,verb,inputSha256,ordinal)=>hash({parent,machine,verb,inputSha256,ordinal}),verify:()=>true,beforeIntent:async(_,e)=>e.kind==='begin' && e.step==='restore',
      confirmedRevocations:(_,r)=>r.sites.map(s=>s.machine),retirement:{scope:()=>retained.scope,read:(_,__,ref)=>os.inputs.get(ref.artifact.sha256)!}};
    let pendingResult:Extract<import('../fleet-migration').MigrationEvent,{kind:'result'}>|undefined;
    const complete=scenario==='complete';
    const s=complete?preparedJournal(spec,ports,retained.scope,(machine,action,name,value,slot='act')=>{
      const data=Buffer.from(canonicalJson(value));os.inputs.set(hash(value),data);
      return {machine,ref:{from:{run,action,slot},artifact:{name,bytes:data.length,sha256:hash(value)}}};
    }).seed:trialJournal(spec,ports);
    if(!complete){
      const read=documents(f);
      const delivery=await read(site,s.log);
      const installedBuilds=machines.map(machine=>({machine,core:core(machine),tree:hash(machine),handler:sha,
        node:{sha256:sha,version:'22.19.0',abi:'127',platform:machine===hub?'darwin':'linux',arch:machine===hub?'arm64':'x64'}}));
      expect(delivery.approved).toEqual({installedBuilds,managers,roots:{...f.roots,rootIdentities:f.rootIdentities},installed:f.installed,readiness:spec.stages![hub].receipt,staticInspection:f.staticInspection,shim:f.shim});
      expect(delivery.current['writer-authority']).toMatchObject({name:'writer-authority.json',frame:{machine:hub,revision:s.log.revision,specSha256:s.log.specSha256,pins:f.writers.pins}});
      delivery.approved.managers.route.socket='/substitute';
      expect((await read(site,s.log)).approved.managers.route.socket).toBe(os.socket);
      for(const change of [{loader:'/other',shim:{...f.shim,path:'/other'}},{deployPolicySha256:sha},{priorGeneration:1},{shim:{...f.shim,sha256:hash('other')}},
        {installed:{...f.installed,treeSha256:sha}},{managerInventory:{...managers,route:{...managers.route,socket:'/other'}}},
        {roots:{...f.roots,roots:['/other']}}]){
        await expect(async()=>documents({...f,...change})(site,s.log)).rejects.toThrow();
      }
      s.stop();const parent=s.begin('prepare');
      const sequence:string[]=[];
      const d:driver.Driver={run:{...replayMigration(s.log,spec,ports),outcome:'active'},cut:spec.cut,sites:machines,
        check:async()=>{},read:unused,transfer:unused,hubAct:unused,observe:unused,
        async cold(){return {census:{valid:true,strictness:'migration',unknown:0,homes:[],turns:[],busy:[],writers:artifact('writers.json')},restarters:{strictness:'migration',ok:true}};},
        async inputs(target,verb,doc){
          const data=Buffer.from(canonicalJson(doc)),input={machine:target,ref:{from:{run,action:hash([target,verb,doc]),slot:'inputs'},artifact:{name:'inputs.json',bytes:data.length,sha256:hash(doc)}}};
          os.inputs.set(hash(doc),data);s.add({kind:'inputs',parent,verb,pin:input});return input.ref;
        },
        async effect(target,verb,ref,sample=0){
          sequence.push(`${verb}:${sample}`);
          const action=s.child(parent,target,verb,sample);
          const reserve=s.log.journal.at(-3)!.event,result=s.log.journal.at(-1)!.event;
          if(reserve.kind!=='reserve'||result.kind!=='result'||!result.pin)throw Error('missing-result');
          reserve.input={machine:target,ref};reserve.inputsSha256=ref.artifact.sha256;
          if(verb!=='db:inventory'){
            result.pin.ref.artifact.name=verb==='db:list'?'store-list.json':verb==='catalog:retire'?'retirement.json':'settlement.json';
            return result.pin.ref;
          }
          s.log.journal.pop();s.log.revision--;
          let reads=0;
          const deadline=Date.now()+120000;
          const failed=await driver.settleDispatchedChild(action,async()=>{effects++;throw Error('lost reply');},async()=>{
            expect(replayMigration(s.log,spec,ports).children.at(-1)?.result).toBeNull();
            const result=await observeChild(action,async()=>++reads===1?{kind:'pending',phase:'act',reason:'dispatch-pending'}:
              {kind:'failed',reason:'explicit-failure',result:{kind:'result',action,outcome:'failed',pin:null,observation:null}},Date.now(),deadline);
            if(!result)throw new ChildPending(action,deadline);
            return result;
          });
          expect(reads).toBe(2);
          if(outcome)pendingResult=outcome==='failed'?failed!:result;
          else s.add(failed!);
          throw Error('inventory-failed');
        },
      };
      const preparation=bindJournalPreparation(d,{
        retirement:async()=>null,completed:async()=>null,recover:async()=>{},scopeDocument:async()=>Buffer.from(canonicalJson(retained.scope)),
        projectScope(raw){const value=parseScopeDocument(raw);return {cohort:value.cohort.map(r=>r.id),limits:value.limits};},
        inputDocument:trialInputDocument(async()=>({version:1,verb:'db:inventory',pass:'before'})),
        verifyPins:unused,verifyPlan:unused,syncIntent:unused,delivery:unused,compareInventory:unused,compareBackups:unused,planScope:unused,
      });
      await expect(prepareLedger(d,preparation)).rejects.toThrow('inventory-failed');
      expect(sequence).toEqual([...['db:settle:0','db:list:0','db:settle:1','catalog:retire:0'].flatMap(v=>Array(8).fill(v)),'db:inventory:0']);
    }
    put(join(dir,'spec.json'),spec);put(join(dir,'fleet.json'),s.log);
    const record=migrationJournal(dir,spec,ports);
    let queries=0,unresolved=true;
    const journal=driverJournal(record,{check:async()=>{},read:unused,plan:unused,copy:unused,inputs:unused,cold:unused,observe:unused,dispatch:unused,
      async settle(child){
        if(!outcome)throw Error('unexpected settlement');
        queries++;expect(child.action).toBe(pendingResult!.action);
        if(unresolved)throw new ChildPending(child.action,Date.now()+1000);
        return pendingResult!;
      },
      revoke:async()=>{},async restore(state,plan){
        if(complete)expect(plan?.ref.artifact.name).toBe('summary.json');else expect(plan).toBeNull();
        return state.roots.filter(r=>r.intent.step==='restore').map(({intent:{target,action}})=>{
          const pin={machine:target,ref:{from:{run,action,slot:'act'},artifact:artifact('proof.json')}};
          return {kind:'proof',role:'restored',pin,observation:{...pin.ref,from:{run,action,slot:slot(action)}},expiresAt:2000};
        });
      },
    });
    if(complete){
      const sites=new Map([...owner.sites].map(([m,member])=>[m,{...member,cut:spec.cut,ctx:{...member.ctx,local:m===hub?{}:null}}]));
      const providers=new Map(['preflight','stage','pause','stop'].map(step=>[step,{act:unused,observe:unused}]));
      const done=await driver.drive(dir,{sites,providers,cut:spec.cut,journal,migration:{id:spec.cut.id},
        report:async()=>{},preconditions:unused,checkIn:unused} as unknown as driver.DriverPorts);
      expect(done.outcome).toBe('trial-complete');
      const finished=await record.read();
      expect(finished.events.filter(e=>e.kind==='restored')).toHaveLength(8);
      expect(finished.firstApply).toBeNull();return;
    }
    if(outcome){
      const member={ctx:{site,local:{readReceipt:unused}},route:null} as unknown as Parameters<NonNullable<typeof journal.recoverTrial>>[1] extends ReadonlyMap<string,infer T> ? T : never;
      const sites=new Map([[hub,member]]),pending=await journal.fleet.openRun(dir);
      await expect(journal.recoverTrial!(pending,sites)).rejects.toThrow('child-pending');
      expect((await record.read()).children.at(-1)?.result).toBeNull();
      unresolved=false;
      expect(await journal.recoverTrial!(await journal.fleet.openRun(dir),sites)).toBe('trial-restored');
      const restored=await record.read();
      expect(restored.children.at(-1)?.result?.outcome).toBe(outcome);
      expect(restored.outcome).toBe('trial-restored');expect(queries).toBe(2);
      return;
    }
    expect(await journal.recoverTrial!(await journal.fleet.openRun(dir),new Map())).toBe('trial-restored');
    expect((await record.read()).outcome).toBe('trial-restored');
  };
  const unused=async():Promise<never>=>{throw Error('unexpected dispatch');};
  const out:string[]=[],errors:string[]=[];
  const invoke=(args:string[])=>runDeploy(root,args,{out:s=>out.push(s),err:s=>errors.push(s)},{...installedOwner(root),async launchDeploy(r,input,spent){try{return await launchDeploy(r,input,spent);}catch(e){errors.push(String((e as Error).stack));throw e;}},async checkLaunch(r,input,route){try{await checkLaunch(r,input,route);}catch(e){errors.push(String((e as Error).stack));throw e;}},async enrollment(){return {hub,peers,cohort};},async readRelease(){return release;},async cacheInputs(){return root;}});
  expect(await invoke(['--release',file,'--migration','ledger-v15','--trial',...flags]),errors.join('')).toBe(3);
  expect(os.steps).toEqual(['ready',...Array(8).fill('stage'),...Array(8).fill('snapshot'),...(scenario==='start' || scenario==='quiesce'?['trial-start']:[])]);
  if(scenario==='quiesce')return checkOrder();
  if(scenario==='complete'){
    expect(await invoke(['--status',run]),errors.join('')).toBe(0);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({run,outcome:'trial-complete'});
    expect({launches,effects}).toEqual({launches:1,effects:0});return;
  }
  if(scenario==='start'){
    expect(await invoke(['--status',run])).toBe(3);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({run,outcome:'active',revision:0});return;
  }
  if(scenario!=='restore' && scenario!=='complete'){
    for(const operation of ['--status','--resume']){
      expect(await invoke([operation,run])).toBe(1);
      expect(JSON.parse(out.at(-1)!)).toMatchObject({run,outcome:'blocked',reason:scenario==='missing'?'snapshot-inspection':'trial-enrollment-tree',newApprovalRequired:true});
    }
    expect({launches,effects}).toEqual({launches:1,effects:0});
    expect(existsSync(join(dir,'fleet.json'))).toBe(false);
    expect(existsSync(join(base,'approval-attempts',`${run}.json`))).toBe(true);
    await checkLaunch(root,{release,approval:{...approval,attempt:id(18)}});
    const next=await saveDeployApproval(root,{archiveSha256:sha,manifestSha256:sha,releaseSha256:sha,platformsSha256:sha,hub,controller,peers,cohort,
      operation:'trial',migration},()=>id(18));
    expect(next.attempt).toBe(id(18));return;
  }
  expect(await invoke(['--status',run])).toBe(1);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({run,outcome:'trial-restored'});
  expect(await invoke(['--resume',run])).toBe(1);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({run,outcome:'trial-restored'});
  await expect(saveDeployApproval(root,{archiveSha256:sha,manifestSha256:sha,releaseSha256:sha,platformsSha256:sha,hub,controller,peers,cohort,
    operation:'migration',migration:{...migration,mode:'apply'}},()=>id(18))).rejects.toThrow('approval-active');
  expect({launches,effects}).toEqual({launches:1,effects:1});
}


test('launchDeploy resumes eight sites forward after losing the first write and holds a missing predecessor',async()=>{
  const {root,dir,put,peers,sha,window}=await setupLaunch();
  const approval={version:1 as const,attempt:run,archiveSha256:sha,manifestSha256:sha,platformsSha256:sha,hub,controller,peers};
  const release={archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join('\n'),pi:'1.2.3',lockSha256:sha,readyAt:1,schema:15};
  const cut={id:'ledger-v15' as const,mode:'apply' as const,attempt:run,approval:hash(approval),release:sha,scope:sha,policy:sha,
    old:map(hash),helper:helperPins(machines,sha),helperManifestSha256:sha,environment:'isolated' as const,window};
  const spec={version:3 as const,run,hub,machines,cut,cutPin:{attempt:run,sha256:sha,bytes:1},schema:15,readyAt:1,build:fixtureBuild,
    archiveSha256:sha,releaseSha256:sha,authoritySha256:cut.approval,scopeSha256:sha,rosterSha256:sha,settings:map(hash),runtime:'node',
    ...workerPins(run,map(hash)),generations:map(()=>2),drainBudgetMs:120000 as const,homes:[{machine:hub,sessionId:controller,role:'controller' as const,owner:{pid:1,birth:'old'},epoch:1,build:'old'}]};
  const ports:MigrationPorts={verify:()=>true,beforeIntent:async()=>true,
    actionId:(parent,machine,verb,inputSha256,ordinal)=>hash({parent,machine,verb,inputSha256,ordinal})};
  vi.spyOn(recordIO,'sample').mockResolvedValue({at:1500,mono:1500,up:1500,boot:id(100)});
  const s=trialJournal(spec,ports);s.stop();
  const prepare=s.begin('prepare');
  const all=(verb:Parameters<typeof s.child>[2],sample=0)=>{for(const m of machines)s.child(prepare,m,verb,sample);};
  all('db:settle');all('db:inventory');all('db:backup-a');s.child(prepare,hub,'pin:backup-a');s.child(prepare,hub,'db:sync');
  all('db:streams');all('db:streams',1);all('db:inventory',1);all('db:backup-b');s.child(prepare,hub,'pin:backup-b');all('db:collect');
  const planPin=s.proof('plan',hub,s.child(prepare,hub,'db:plan'));all('db:distribute');
  s.add({kind:'finish',action:prepare,pin:planPin});
  const parent=s.begin('convert');
  for(const verb of ['db:inventory','db:repeat','db:preflight'] as const){
    for(const m of machines)s.child(parent,m,verb,0,'convert');
    if(verb==='db:repeat')s.child(parent,hub,verb,1,'convert');
  }
  const order=[...machines.slice(1),hub],writes:string[]=[],events:string[]=[];
  const units=order.map((machine,i)=>({machine,id:machine,pass:'base' as const,files:[`/fixture/${machine}`],requires:i?[order[i-1]]:[],proofs:[],exports:[]}));
  const files:CheckedFile[]=units.map(({machine,files})=>({machine,globalRoot:'/fixture',release:sha,manifest:sha,generation:sha,
    dispositions:[],homes:[],plan:null,roots:[],inventory:{version:14,scope:'global',file:{path:files[0],dev:'1',ino:'2',birthtimeNs:null,instance:machine,sha256:sha},
    machine,stream:'stream',storeKey:'global',nativeProject:null,head:0,digest:sha,schema:[],tables:{}}}));
  const plan={plan:artifact('plan.json'),manifest:artifact('manifest.json'),cohort:`ledger-${run}`,confirm:sha,parts:[],release:sha,limit:100,scopeSha256:sha,backups:{}};
  const first={machine:order[0],ref:{from:{run,action:hash('first'),slot:'inputs'},artifact:artifact('inputs.json')}};
  const unused=async():Promise<never>=>{throw Error('unexpected effect');};
  const sites=new Map(machines.map(machine=>{
    const fake=deployFakes();
    return [machine,{core:'local',peer:null,route:fake.route,ctx:{site:{...fake.site,machine},stage:{node:{path:'/fixture/node',sha256:sha},
      archiveSha256:sha,workerSha256:hash(machine),manifest:planPin.ref},verify:unused,local:null}}];
  }));
  let count=0,missing=true;
  os.start=async()=>{
    const crash=count++===0;
    if(crash){put(join(dir,'spec.json'),spec);put(join(dir,'fleet.json'),s.log);}
    const record=migrationJournal(dir,spec,ports);
    const journal=driverJournal(record,{check:async()=>{},read:unused,plan:unused,
      async copy(source,machine){return {machine,ref:{...source.ref,from:{run,action:hash([source,machine]),slot:'in'}}};},inputs:unused,cold:unused,observe:unused,revoke:unused,restore:unused,
      async dispatch(child){
        const latched=await record.read();
        expect(latched.firstApply).toEqual(first);expect(latched.applyIntent?.unit).toBe(child.target);
        writes.push(child.target);
      },async settle(child){
        if(crash)throw Error('lost reply');
        const pin={machine:child.target,ref:{from:{run,action:child.action,slot:'act'},artifact:artifact('result.json')}};
        return {kind:'result',action:child.action,outcome:'success',pin,observation:{from:{...pin.ref.from,slot:slot(child.action)},artifact:artifact('observe.json')}};
      }});
    const d:Driver={run:await journal.fleet.openRun(dir),cut,sites:machines,check:async()=>{},read:unused,
      async transfer(machine,to,ref){return (await journal.copy({machine,ref},to,parent)).ref;},
      async effect(machine,verb,input){
        if(verb==='db:apply')writes.push(machine);
        events.push(`${verb}:${machine}`);
        if(verb==='db:committed'){
          const {children}=await record.read();
          const prior=children.find(c=>c.target===machine && c.verb===verb)?.result;
          if(prior?.outcome==='success')return prior.pin.ref;
          const checked=children.find(c=>c.target===machine && c.verb==='db:preflight')?.result;
          if(checked?.outcome!=='success')throw Error('missing preflight');
          const {action}=await record.intent({parent,step:'convert',verb,target:machine,input:checked.pin,inputsSha256:null,sample:0});
          const ref={from:{run,action,slot:'act'},artifact:artifact('result.json')};
          await record.append((await record.read()).revision,{kind:'result',action,outcome:'success',pin:{machine,ref},
            observation:{from:{run,action,slot:slot(action)},artifact:artifact('observe.json')}});
          return ref;
        }
        return {from:{run,action:hash([machine,verb,input]),slot:'act'},artifact:artifact('result.json')};
      }};
    const apply:ApplyPorts={...applyJournal(record,journal,sites),async contain(){events.push('contained');},
      async requireTrial(){return planPin.ref;},async repeatLedger(){return {plan,units};},async reopenSealed(){return {plan,units};},
      async checked(){return files;},
      async confirmCut(open,digest){
        const head=await record.read(),location=decisionFiles(head);
        const scopeDocument={controller,router:piSessionId(2),command:sha,helper:helperPins(machines,sha),helperManifestSha256:sha,successor:null,policy:sha,release:sha,environment:cut.environment,
          machines:machines.map(id=>({id,build:cut.old[id],core:'local'}))};
        const decision=createCutDecision(fileCutDecisionPorts({...location,now:()=>1500,locked:(r,fn)=>recordIO.locked(r.directory,fn),
          current:async()=>({run,revision:head.revision,mode:'apply',stage:'repeated',scopeDocument,scope:hash(scopeDocument),
            approval:cut.approval,sites:machines,cohort:plan.cohort,release:sha,plan:digest,windowStart:0,expires:window.end,
            repeat:hash('repeat'),backup:hash('backup'),holds:0,firstApply:null,committed:null})}));
        mkdirSync(dirname(location.request),{recursive:true,mode:0o700});
        await decision.requestCut(open,digest);
        expect(waitingForPlan(head)).toBe(digest);
        expect(await planCommand(root,run)).toContain(`${join(dir,'operator/dist/roam/cli.mjs')} roam deploy --approve-plan ${run}`);
        expect(writes).toEqual([]);
        await expect(decision.confirmCut(open,digest)).rejects.toThrow();
        const request=readFileSync(location.request);
        writeFileSync(location.answer,encodePlanAnswer(request,'approve'),{mode:0o600,flag:'wx'});
        await expect(decision.confirmCut({...open,revision:open.revision+1},digest)).rejects.toThrow('stale-decision');
        await decision.confirmCut(open,digest);
        await expect(decision.confirmCut(open,digest)).rejects.toThrow();
        expect(waitingForPlan(head)).toBeUndefined();
        expect(()=>verifyDecision(head,hash('drift'))).toThrow('apply-decision-unverified');
        return verifyDecision(head,digest);
      },async authorize(_,verified,answer){verifyDecision(await record.read(),verified.confirm,answer);},async verifyRetired(){},async verifyBackupSet(){},
      async cold(){return {census:{strictness:'migration',valid:true,homes:[],writers:artifact('writers.json'),unknown:0,turns:[],busy:[]},restarters:{ok:true,strictness:'migration'}};},
      async observe(){return units.map(({machine,files})=>({machine,file:files[0],...(writes.includes(machine)?
        {state:'committed' as const,schema:15,backup:artifact('product.db')}:{state:'untouched' as const})}));},
      async prepare(_,__,job){
        if(job.verb==='db:apply' && job.unit.machine===first.machine){
          await record.append((await record.read()).revision,{kind:'inputs',parent,verb:'db:apply',pin:first});
          return {input:first.ref,parent,sample:0};
        }
        if(job.verb==='db:proof'){
          expect(job.completed.map(c=>c.unit)).toEqual(job.unit.requires);
          const state=await record.read(),[completed]=job.completed;
          const producer=state.children.find(c=>c.target===completed.machine && c.verb==='db:committed')?.result;
          if(producer?.outcome!=='success')throw Error('missing predecessor');
          expect(state.transfers.find(t=>t.pin.ref.from.action===completed.ref.from.action)?.source).toEqual(producer.pin);
          if(missing)throw Error('ledger-completion-missing');
        }
        return {input:planPin.ref,parent,sample:0};
      },proof(){throw Error('unexpected export');},async verifyCommitted(unit){expect(writes).toContain(unit.machine);}};
    const convert=createLedgerApply(apply);
    if(crash){await expect(convert(d,planPin.ref)).rejects.toBeInstanceOf(ForwardOnly);throw Error('owner exited');}
    await expect(convert(d,planPin.ref)).rejects.toMatchObject({message:'ledger-forward-only',reason:'ledger-completion-missing'});
    expect(writes).toEqual([order[0]]);missing=false;
    await convert(d,planPin.ref);
    const active=JSON.parse(readFileSync(join(root,'roam/deploy/active.json'),'utf8'));
    put(join(dir,'owner.json'),{version:1,run,launch:active.launch,pid:2147483600,birth:'synthetic'});os.running=true;
  };
  await expect(launchDeploy(root,{approval,release})).rejects.toThrow("owner exited");
  expect(writes,events.join(' ')).toEqual([order[0]]);
  expect((await launchDeploy(root,{resume:run})).run).toBe(run);
  expect(writes).toEqual(order);expect(count).toBe(2);
  expect(events.filter(v=>v==='contained')).toHaveLength(2);
  expect((await migrationJournal(dir,spec,ports).read()).roots.some(r=>r.intent.step==='restore')).toBe(false);
});


async function joinedApply(fault?:ScanFault){
  const setup=await setupLaunch();
  os.peerHomes=true;
  const {policy}=writeEnrollmentPolicy(setup);
  await exerciseApplyJoin({...setup,policySha256:hash(policy),run,hub,controller,machines,os,async start(join:HubJoin){
    await driveTrial(setup.root,run,setup.dir,hubOwner(setup.root,join),'apply');
  }},fault);
}

test('the injected HubJoin carries a saved apply from launch through the plan wait to all eight adoptions',async()=>{
  await joinedApply();
});

test.each(['replaced backup B','owner before read','owner after read','journal changed during read',
  'restarter before read','restarter after read','store WAL',
  'changed distributed plan','wrong local plan member','foreign backup reply'] as const)(
  'joined conversion holds before the first write: %s',async fault=>{await joinedApply(fault);});

test('unregistered apply refuses before looking up or consuming an approval',async()=>{
  const {root,base,sha,window}=await setupLaunch();
  const enrollment=vi.fn(async():Promise<never>=>{throw Error('unexpected enrollment');});
  const errors:string[]=[];
  const code=await runDeploy(root,['--release',join(root,'archive.tgz'),'--migration','ledger-v15','--scope-sha256',sha,
    '--context-sha256',sha,'--environment','isolated','--window-start','0','--window-end',String(window.end)],
    {out:()=>{},err:text=>errors.push(text)},{...installedOwner(root),enrollment});
  expect(code).toBe(1);expect(errors).toEqual(['Apply bindings missing.\n']);
  expect(enrollment).not.toHaveBeenCalled();expect(existsSync(join(base,'approval-attempts'))).toBe(false);
});
