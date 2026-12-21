import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {expect,test,vi} from 'vitest';
import {runDeploy} from '../deploy-cli';
import {launchDeploy,checkLaunch} from '../deploy-owner';
import {saveDeployApproval,retainedRunCut} from '../deploy-approve';
import {describeCutScope,type Scope} from '../deploy-cut-approval';
import {snapshotTrial,type TrialOwnerIO} from '../deploy-trial-compose';
import {type OwnerDeployment} from '../deploy-compose';
import {canonicalJson} from '../deploy-wire';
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
    facts:map(m=>({rosterSha256:hash(m),settingsSha256:hash(m),homes:m===hub?[{machine:hub,sessionId:controller,owner:{pid:1,birth:'one'},epoch:1,role:'controller',build:'old'}]:[]}))})}));
const id=(i:number)=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
const machines=Array.from({length:8},(_,i)=>id(i+1)),hub=machines[0],run=id(10),controller=id(11);
const hash=(v:unknown)=>createHash('sha256').update(canonicalJson(v)).digest('hex');
const map=<T>(f:(m:string)=>T)=>Object.fromEntries(machines.map(m=>[m,f(m)]));
const slot=(m:string)=>`observe-${hash(m).slice(0,32)}`;
const artifact=(name:string)=>({name,sha256:hash(name),bytes:1});
const stage=(m:string)=>({from:{run,action:'stage',slot:slot(m)},artifact:artifact('stage.json'),receipt:artifact('receipt.json')});

test('launch and resume an ordered trial after a delayed child fails before a plan',async({onTestFinished})=>{
  const checkout=realpathSync(mkdtempSync(join(tmpdir(),'j-'))),root=join(checkout,'.spider','scratch','global'),base=join(root,'roam/deploy'),dir=join(base,'runs',run);
  const server=createServer();
  onTestFinished(async()=>{vi.unstubAllEnvs();if(server.listening)await new Promise<void>(ok=>server.close(()=>ok()));rmSync(checkout,{recursive:true,force:true});});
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
  const scope:Scope={machines:[{uuid:hub,core:'local'},...peers].map(({uuid:id,core})=>({id,core,build:hash(id)})),controller,router:run,command:sha,successor:null,
    helper:sha,policy:sha,release:sha,environment:'isolated',limits:map(()=>({partBytes:1000,planBytes:2000}))};
  const {scopeSha256,contextSha256,environment}=describeCutScope(scope,window),migration={window,scopeSha256,contextSha256,environment,mode:'trial' as const};
  put(join(base,'cut-inputs',`${scopeSha256}.json`),scope);
  const approval=await saveDeployApproval(root,{archiveSha256:sha,manifestSha256:sha,releaseSha256:sha,platformsSha256:sha,hub,controller,peers,cohort,operation:'trial',migration},()=>run);
  const release={archiveSha256:sha,releaseSha256:sha,build:fixtureBuild.join('\n'),pi:'1.2.3',lockSha256:sha,readyAt:1,schema:15};
  let launches=0,effects=0;
  os.start=async()=>{
    launches++;
    expect(existsSync(join(base,'approval-attempts',`${run}.json`))).toBe(true);
    const active=JSON.parse(readFileSync(join(base,'active.json'),'utf8'));
    put(join(dir,'owner.json'),{version:1,run,launch:active.launch,pid:1,birth:'synthetic'});
    const retained=retainedRunCut(root,approval);
    const {spec}=await snapshotTrial(root,{approval,retained,release,pins:workerPins(run,map(hash))} as OwnerDeployment);
    expect(os.steps).toEqual([...Array(8).fill('stage'),...Array(8).fill('snapshot')]);
    const ports:MigrationPorts={actionId:(parent,machine,verb,inputSha256,ordinal)=>hash({parent,machine,verb,inputSha256,ordinal}),verify:()=>true,beforeIntent:async()=>false,
      confirmedRevocations:(_,r)=>r.sites.map(s=>s.machine),retirement:{scope:()=>retained.scope,read:(_,__,ref)=>os.inputs.get(ref.artifact.sha256)!}};
    const s=trialJournal(spec,ports);s.stop();const parent=s.begin('prepare'),lists=new Map<string,Pin['ref']>();
    const durable:{verb:'db:settle'|'catalog:retire';pin:Pin}[]=[];
    for(const [verb,sample] of [['db:settle',0],['db:list',0],['db:settle',1],['catalog:retire',0]] as const)for(const target of machines){
      const doc=verb==='db:list'?{version:1,verb}:verb==='catalog:retire'?{version:1,verb,mode:'skip'}:sample?{version:1,verb,scope:'stores',input:lists.get(target)}:{version:1,verb,scope:'global'};
      const data=Buffer.from(canonicalJson(doc)),input={machine:target,ref:{from:{run,action:hash([target,verb,sample]),slot:'inputs'},artifact:{name:'inputs.json',bytes:data.length,sha256:hash(doc)}}};
      os.inputs.set(hash(doc),data);s.add({kind:'inputs',parent,verb,pin:input});s.child(parent,target,verb,sample);
      const reserve=s.log.journal.at(-3)!.event,result=s.log.journal.at(-1)!.event;
      if(reserve.kind!=='reserve'||result.kind!=='result'||!result.pin)throw Error('missing-result');
      reserve.input=input;reserve.inputsSha256=hash(doc);
      result.pin.ref.artifact.name=verb==='db:list'?'store-list.json':verb==='catalog:retire'?'retirement.json':'settlement.json';
      if(verb==='db:list')lists.set(target,result.pin.ref);else durable.push({verb,pin:result.pin});
    }
    const action=s.child(parent,hub,'db:inventory');s.log.journal.pop();s.log.revision--;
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
    s.add(failed!);s.add({kind:'revoke-permits'});
    for(const m of [...machines.slice(1),hub]){const a=s.begin('restore',m);s.add({kind:'finish',action:a,pin:s.proof('restored',m,a)});}
    s.add({kind:'close',outcome:'trial-restored',effects:durable});
    expect(replayMigration(s.log,spec,ports).outcome).toBe('trial-restored');
    put(join(dir,'spec.json'),spec);put(join(dir,'fleet.json'),s.log);
  };
  const unused=async():Promise<never>=>{throw Error('unexpected dispatch');};
  const trial:TrialOwnerIO={bindings:unused,pipeline:unused,retirementFiles:unused};
  const out:string[]=[],errors:string[]=[];
  const invoke=(args:string[])=>runDeploy(root,args,{out:s=>out.push(s),err:s=>errors.push(s)},{trial,async launchDeploy(r,input){try{return await launchDeploy(r,input);}catch(e){errors.push(String((e as Error).stack));throw e;}},async checkLaunch(r,input){try{await checkLaunch(r,input);}catch(e){errors.push(String((e as Error).stack));throw e;}},async enrollment(){return {hub,peers,cohort};},async readRelease(){return release;},async cacheInputs(){return root;}});
  expect(await invoke(['--release',join(root,'bundle.tgz'),'--migration','ledger-v15','--trial','--scope-sha256',scopeSha256,'--context-sha256',contextSha256,'--environment',environment,'--window-start','0','--window-end',String(window.end)]),errors.join('')).toBe(3);
  expect(await invoke(['--status',run])).toBe(1);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({run,outcome:'trial-restored'});
  expect(await invoke(['--resume',run])).toBe(1);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({run,outcome:'trial-restored'});
  expect({launches,effects}).toEqual({launches:1,effects:1});
});
