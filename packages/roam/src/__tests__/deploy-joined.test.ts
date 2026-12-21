import {trialInputDocument} from '../deploy-hub-install';
import {bindJournalPreparation} from '../deploy-ledger-journal-bindings';
import {prepareLedger} from '../deploy-ledger-prepare';
import {parseScopeDocument} from '../deploy-cut-approval';
import {recordIO} from '../fleet-record';
import {migrationJournal} from '../fleet-migration';
import {driverJournal} from '../fleet-driver-journal';
import {snapshotDocuments,type EnrollmentPolicyPort} from '../deploy-hub-enrollment';
import type {SnapshotFacts} from '../deploy-snapshot';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {expect,onTestFinished,test,vi} from 'vitest';
import {runDeploy} from '../deploy-cli';
import {launchDeploy,checkLaunch} from '../deploy-owner';
import {saveDeployApproval,retainedRunCut} from '../deploy-approve';
import {describeCutScope,type Scope} from '../deploy-cut-approval';
import {snapshotTrial,type TrialOwnerIO} from '../deploy-trial-compose';
import {type OwnerDeployment} from '../deploy-compose';
import {canonicalJson,type Site} from '../deploy-wire';
import {workerPins} from '../fleet-record';
import {replayMigration,type MigrationPorts,type Pin} from '../fleet-migration';
import {ChildPending,observeChild} from '../fleet-driver-journal';
import * as driver from '../deploy-driver';
import {trialJournal} from './deploy-ledger-journal-fixture';
import {fixtureBuild} from './deploy-fakes';

const os=vi.hoisted(()=>({entry:'',socket:'',steps:[] as string[],start:async()=>{},inputs:new Map<string,Buffer>()}));
vi.mock('../package-layout',()=>({roamingCliEntry:()=>os.entry}));
vi.mock('../service-manager',()=>({launchctlBinary:()=>'/fake-manager'}));
vi.mock('../host-config',()=>({loadHerdrConfig:(root:string)=>({agentDirectory:root,core:{binary:'/fake-core'}})}));
vi.mock('@spider/herdr/client/hc',async orig=>({...await orig<typeof import('@spider/herdr/client/hc')>(),observeCoreIdentity:async()=>({coreId:'local'})}));
vi.mock('@spider/herdr/client/parse',async orig=>({...await orig<typeof import('@spider/herdr/client/parse')>(),selectedSocket:()=>os.socket}));
vi.mock('node:child_process',async orig=>{
  const actual=await orig<typeof import('node:child_process')>();
  const execFile=Object.assign(()=>{throw Error('unexpected process');},{[Symbol.for('nodejs.util.promisify.custom')]:async (file:string,args:string[])=>{
    if(file!=='/fake-manager')throw Error('unexpected manager');
    if(args[0]==='bootstrap')await os.start();
    else if(args[0]!=='print')throw Error('unexpected operation');
    return {stdout:'',stderr:''};
  }});
  return {...actual,execFile};
});
vi.mock('../deploy-hub-evidence',()=>({confirmedMarkers:()=> (_spec:unknown,{sites}:{sites:{machine:string}[]})=>sites.map(s=>s.machine),
  retainedEvidence:()=>({verify:()=>true,read:(pin:Pin)=>os.inputs.get(pin.ref.artifact.sha256)})}));
vi.mock('../deploy-hub-stage',()=>({stageSite:async (_r:string,_o:unknown,m:string)=>{os.steps.push('stage');return {ref:stage(m)};},
  checkedSiteStage:async (_r:string,_o:unknown,m:string)=>({ref:stage(m),generation:2})}));
vi.mock('../deploy-route',async orig=>({...await orig<typeof import('../deploy-route')>(),snapshotSite:async()=>{os.steps.push('snapshot');},
  snapshotInputs:async()=>({snapshots:map(m=>({from:{run,action:'snapshot',slot:slot(m)},artifact:artifact('snapshot.json')})),
    facts:map(m=>{
      const homes=m===hub?[{machine:hub,sessionId:controller,owner:{pid:1,birth:'one'},epoch:1,role:'controller',build:'old'}]:[];
      const sessions=homes.map(home=>({home,core:'local',kind:'managed',launcher:'herdr-pane',uid:501,createdAt:1,boot:'test',terminal:'t',cwd:'/fixture',file:'/fixture/a',provider:'test',model:'test',thinking:'off'}));
      return {rosterSha256:hash(sessions),settingsSha256:hash(m),homes,sessions};
    })})}));
const id=(i:number)=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
const machines=Array.from({length:8},(_,i)=>id(i+1)),hub=machines[0],run=id(10),controller=id(11);
const hash=(v:unknown)=>createHash('sha256').update(canonicalJson(v)).digest('hex');
const map=<T>(f:(m:string)=>T)=>Object.fromEntries(machines.map(m=>[m,f(m)]));
const slot=(m:string)=>`observe-${hash(m).slice(0,32)}`;
const artifact=(name:string)=>({name,sha256:hash(name),bytes:1});
const stage=(m:string)=>({from:{run,action:'stage',slot:slot(m)},artifact:artifact('stage.json'),receipt:artifact('receipt.json')});

test.each(['success','failed'] as const)('launch and recover a pending %s child before a plan',async(outcome)=>{
  os.steps=[];os.inputs.clear();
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
  const sha=hash('archive'),window={start:0,end:Number.MAX_SAFE_INTEGER};
  const roots={approved:[root],transcripts:[root],formerWriters:[],state:[]};
  const managers={route:{coreId:'local',socket:os.socket},owner:{label:`com.spider.deploy.${run}`,pid:1,birth:"synthetic"},expected:[]};
  const policy={v:2 as const,machines:map(()=>({reserveBytes:10,roots,shim:{path:'/loader',sha256:sha},managers:[{kind:'service',id:'fixture',owner:managers.owner,route:managers.route}]}))};
  put(join(base,'cut-inputs',`${hash(policy)}.json`),policy);
  const scope:Scope={machines:[{uuid:hub,core:'local'},...peers].map(({uuid:id,core})=>({id,core,build:hash(id)})),controller,router:run,command:sha,successor:null,
    helper:sha,policy:hash(policy),release:sha,environment:'isolated',limits:map(()=>({partBytes:1000,planBytes:2000}))};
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
  os.start=async()=>{
    launches++;
    expect(existsSync(join(base,'approval-attempts',`${run}.json`))).toBe(true);
    const active=JSON.parse(readFileSync(join(base,'active.json'),'utf8'));
    put(join(dir,'owner.json'),{version:1,run,launch:active.launch,pid:1,birth:'synthetic'});
    const retained=retainedRunCut(root,approval);
    const site:Site={machine:hub,role:'hub',root,agentDir:root,runDir:join(base,'runs')};
    const owner={approval,retained,release,pins:workerPins(run,map(hash)),sites:new Map([[hub,{core:'local',ctx:{site,stage:{node:{path:'/fixture/node'},workerSha256:hash(hub),archiveSha256:sha}}}]])} as unknown as OwnerDeployment;
    const header=await snapshotTrial(root,owner),{spec}=header;
    expect(os.steps).toEqual([...Array(8).fill('stage'),...Array(8).fill('snapshot')]);
    const f:SnapshotFacts & {deployPolicySha256:string}={...header.facts![hub],managers,roots:{roots:roots.approved,transcriptRoots:roots.transcripts,formerWriters:[],state:[]},
      installed:{packageDir:'/fixture/pkg',treeSha256:hash(hub),archiveSha256:sha,bundleSha256:sha,publishedSha256:sha,handler:{node:'/fixture/node',entry:'/fixture/handler',nodeSha256:sha,entrySha256:sha}},
      readiness:{fixture:'/fixture/fixture',sha256:sha,inspection:sha,candidate:'/fixture/candidate',newShim:'/fixture/new',newShimSha256:sha},
      shim:{mode:'active',path:'/loader',dev:'1',ino:'2',fileMode:384,sha256:sha},loader:'/loader',loaderSha256:sha,
      activeBuild:release.build,activeCli:'/fixture/pkg/dist/roam/cli.mjs',activeSha256:sha,configSha256:sha,policySha256:sha,deployPolicySha256:hash(policy),
      freeBytes:100,safetyBytes:10,priorGeneration:0,detachedPath:'/fixture',jobs:[{mode:'hub-v0',label:'com.spider.roam.hub-v0',definitionSha256:sha,node:'/fixture/node',path:'/bin',active:true,pid:12,birth:'linux:123'}]};
    const policyPort:EnrollmentPolicyPort={parse:bytes=>JSON.parse(bytes.toString()),managers:()=>structuredClone(managers)};
    const documents=(facts:SnapshotFacts)=>snapshotDocuments(root,owner,{...header,facts:{...header.facts,[hub]:facts}},async()=>({}),policyPort);
    const ports:MigrationPorts={actionId:(parent,machine,verb,inputSha256,ordinal)=>hash({parent,machine,verb,inputSha256,ordinal}),verify:()=>true,beforeIntent:async(_,e)=>e.kind==='begin' && e.step==='restore',
      confirmedRevocations:(_,r)=>r.sites.map(s=>s.machine),retirement:{scope:()=>retained.scope,read:(_,__,ref)=>os.inputs.get(ref.artifact.sha256)!}};
    const s=trialJournal(spec,ports);
    const read=documents(f);
    const delivery=await read(site,s.log);
    expect(delivery.approved).toEqual({managers,roots:f.roots,installed:f.installed,readiness:f.readiness,shim:f.shim});
    delivery.approved.managers.route.socket='/substitute';
    expect((await read(site,s.log)).approved.managers.route.socket).toBe(os.socket);
    for(const change of [{loader:'/other',shim:{...f.shim,path:'/other'}},{deployPolicySha256:sha},{priorGeneration:1},{shim:{...f.shim,sha256:hash('other')}},
      {installed:{...f.installed,treeSha256:sha}},{managers:{...managers,route:{...managers.route,socket:'/other'}}},
      {roots:{...f.roots,roots:['/other']}}]){
      await expect(async()=>documents({...f,...change})(site,s.log)).rejects.toThrow();
    }
    s.stop();const parent=s.begin('prepare');
    const sequence:string[]=[];
    let pendingResult:Extract<import('../fleet-migration').MigrationEvent,{kind:'result'}>|undefined;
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
        pendingResult=outcome==='failed'?failed!:result;throw Error('inventory-failed');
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
    put(join(dir,'spec.json'),spec);put(join(dir,'fleet.json'),s.log);
    vi.spyOn(recordIO,'sample').mockResolvedValue({at:1500,mono:1500,up:1500,boot:id(100)});
    const record=migrationJournal(dir,spec,ports);
    let queries=0,unresolved=true;
    const journal=driverJournal(record,{check:unused,read:unused,plan:unused,copy:unused,inputs:unused,cold:unused,observe:unused,dispatch:unused,
      async settle(child){
        queries++;expect(child.action).toBe(pendingResult!.action);
        if(unresolved)throw new ChildPending(child.action,Date.now()+1000);
        return pendingResult!;
      },
      revoke:async()=>{},async restore(state,plan){
        expect(plan).toBeNull();
        return state.roots.filter(r=>r.intent.step==='restore').map(({intent:{target,action}})=>{
          const pin={machine:target,ref:{from:{run,action,slot:'act'},artifact:artifact('proof.json')}};
          return {kind:'proof',role:'restored',pin,observation:{...pin.ref,from:{run,action,slot:slot(action)}},expiresAt:2000};
        });
      },
    });
    const member={ctx:{site,local:{readReceipt:unused}},route:null} as unknown as Parameters<NonNullable<typeof journal.recoverTrial>>[1] extends ReadonlyMap<string,infer T> ? T : never;
    const sites=new Map([[hub,member]]),pending=await journal.fleet.openRun(dir);
    await expect(journal.recoverTrial!(pending,sites)).rejects.toThrow('child-pending');
    expect((await record.read()).children.at(-1)?.result).toBeNull();
    unresolved=false;
    expect(await journal.recoverTrial!(await journal.fleet.openRun(dir),sites)).toBe('trial-restored');
    const restored=await record.read();
    expect(restored.children.at(-1)?.result?.outcome).toBe(outcome);
    expect(restored.outcome).toBe('trial-restored');expect(queries).toBe(2);
  };
  const unused=async():Promise<never>=>{throw Error('unexpected dispatch');};
  const trial:TrialOwnerIO={bindings:unused,pipeline:unused,retirementFiles:unused};
  const out:string[]=[],errors:string[]=[];
  const invoke=(args:string[])=>runDeploy(root,args,{out:s=>out.push(s),err:s=>errors.push(s)},{trial,async launchDeploy(r,input){try{return await launchDeploy(r,input);}catch(e){errors.push(String((e as Error).stack));throw e;}},async checkLaunch(r,input){try{await checkLaunch(r,input);}catch(e){errors.push(String((e as Error).stack));throw e;}},async enrollment(){return {hub,peers,cohort};},async readRelease(){return release;},async cacheInputs(){return root;}});
  expect(await invoke(['--release',file,'--migration','ledger-v15','--trial',...flags]),errors.join('')).toBe(3);
  expect(await invoke(['--status',run])).toBe(1);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({run,outcome:'trial-restored'});
  expect(await invoke(['--resume',run])).toBe(1);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({run,outcome:'trial-restored'});
  await expect(saveDeployApproval(root,{archiveSha256:sha,manifestSha256:sha,releaseSha256:sha,platformsSha256:sha,hub,controller,peers,cohort,
    operation:'migration',migration:{...migration,mode:'apply'}},()=>id(18))).rejects.toThrow('approval-active');
  expect({launches,effects}).toEqual({launches:1,effects:1});
});
