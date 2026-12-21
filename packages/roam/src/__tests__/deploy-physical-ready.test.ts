import { piSessionId } from "./deploy-session-fixture";
import type {Home} from '../fleet-record';
import {physicalJoin} from '../deploy-production';
import {createHash} from 'node:crypto';
import {expect,test} from 'vitest';
import {canonicalJson,type Site,type Request} from '../deploy-wire';
import {inertNotice} from '../deploy-legacy-shim';
import type {MigrationState} from '../fleet-migration';
import type {Driver} from '../deploy-ledger';
import type {HubChannel} from '../deploy-hub-channel';
import {physicalReady} from '../deploy-physical-ready';

const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const hash=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const run=id(1),hub=id(2),specSha256=hash('spec');
const machines=Array.from({length:8},(_,i)=>id(i+2));
const saved:Home={machine:hub,sessionId:piSessionId(42),epoch:2,role:'controller',build:'old',owner:{pid:215,birth:'first'}};
const schedule=[...machines.slice(1),hub].flatMap(machine=>[`install:${machine}`,`verify:${machine}`]);
function fixture(homes:Home[]=[],sample:Home[]=homes.map(h=>({...h,owner:null})),order=schedule){
  const spec={run,hub,machines,homes,authoritySha256:hash('authority'),scopeSha256:hash('scope'),cut:{mode:'apply'},workers:Object.fromEntries(machines.map(m=>[m,hash(m)])),
    settings:Object.fromEntries(machines.map(m=>[m,hash(`settings-${m}`)])),generations:Object.fromEntries(machines.map(m=>[m,3])),releaseSha256:hash('release')};
  const rows=new Map<string,{data:Buffer;q:Request}>();
  const targets=machines.map(machine=>({target:machine,history:['install','verify'].map(step=>{
    const revision=order.indexOf(`${step}:${machine}`)+2,action=hash(`${step}:${machine}`),nonce=id(100+revision);
    const data=Buffer.from(canonicalJson({run,step,revision,specSha256,filesSha256:spec.workers[machine],generation:3,
      settingsSha256:spec.settings[machine],releaseSha256:spec.releaseSha256,shimSha256:hash(inertNotice(run)),native:{ok:true,launchSha256:hash('launch')},launchSha256:hash('launch')})+'\n');
    const q={action,target:machine,run,step,nonce,revision,specSha256,role:'act',workerSha256:spec.workers[machine]} as Request;
    rows.set(action,{data,q});
    return {intent:{step,target:machine,action},revision,nonce,result:{kind:'success',digest:hash(data)}};
  })}));
  const state={revision:20,targets,spec,specSha256,events:[],progress:{converted:true,ready:false},firstApply:{},applyIntent:{},outcome:'active',
    roots:[{intent:{step:'ready',target:hub,action:hash('ready')},result:null}]};
  const visits:string[]=[];
  let drift='';
  const scope={scopeSha256:spec.scopeSha256,authoritySha256:spec.authoritySha256};
  const channel={evidence:{request:(action:string)=>rows.get(action)!.q,receipt:(q:Request)=>{
    const {data}=rows.get(q.action)!;
    return {r:{effectSha256:hash(data)},files:new Map([['claim.json',data]])};
  }},async refresh(machine:string,request:{kind:string;nonce:string},revision:number){
    expect(request.kind).toBe('readiness');expect(revision).toBe(state.revision);visits.push(machine);
    const data=Buffer.from(canonicalJson({machine,revision,specSha256,workerSha256:spec.workers[machine],settingsSha256:spec.settings[machine],
      ...scope,at:Date.now(),compatible:true,reserved:true,reloadDrain:true,routerHandoff:true,inhibited:machine!==drift,
      homes:sample.filter(h=>h.machine===machine),busy:[]}));
    const action=hash(request.nonce);rows.set(action,{data,q:{} as Request});
    return {kind:request.kind,pin:{machine,ref:{from:{run,action,slot:`observe-${request.nonce.replaceAll('-','')}`},
      artifact:{name:'readiness.json',sha256:hash(data),bytes:data.length}}}};
  },async fresh(pin:{ref:{from:{action:string}}}){return rows.get(pin.ref.from.action)!.data;}} as unknown as HubChannel;
  const driver={run:{specSha256},sites:machines,async check(){}} as unknown as Driver;
  const open=()=>physicalReady({machine:hub,role:'hub'} as Site,{async read(){return state as unknown as MigrationState;}},channel);
  return {driver,state,open,rows,visits,scope,drift:(machine:string)=>{drift=machine;}};
}
test('the hub reopens install and verification evidence in publication order and resamples every site twice',async()=>{
  const f=fixture(),p=f.open(),pins=await p.installed(f.driver);
  const order=[...machines.slice(1),hub];
  expect(pins.map(pin=>pin.machine)).toEqual(order);
  await p.verifyCohortInstall(f.driver,pins);
  expect(f.visits).toEqual([...order,...order]);
  f.drift(machines[1]);
  await expect(f.open().verifyCohortInstall(f.driver,pins)).rejects.toThrow('publication-unverified');
});
test('activation needs the exact stopped home for every enrolled controller',async()=>{
  const f=fixture([saved]),p=f.open();
  await p.verifyCohortInstall(f.driver,await p.installed(f.driver));
  expect(f.visits.filter(m=>m===hub)).toHaveLength(2);
});
test.each(['missing','wrong epoch','live owner','duplicate'] as const)('activation refuses a %s home',async problem=>{
  const stopped={...saved,owner:null};
  const sample=problem==='missing'?[]:problem==='wrong epoch'?[{...stopped,epoch:3}]:problem==='live owner'?[saved]:[stopped,stopped];
  const f=fixture([saved],sample),p=f.open(),pins=await p.installed(f.driver);
  await expect(p.verifyCohortInstall(f.driver,pins)).rejects.toThrow('publication-unverified');
});
test.each(['scopeSha256','authoritySha256'] as const)('activation refuses an unrelated readiness %s even on an empty site',async field=>{
  const f=fixture(),p=f.open(),pins=await p.installed(f.driver);
  f.scope[field]=hash('another scope');
  await expect(p.verifyCohortInstall(f.driver,pins)).rejects.toThrow('publication-unverified');
});
test.each(['install','verify'] as const)('a changed %s claim prevents the activation grant',async step=>{
  const f=fixture();f.rows.get(hash(`${step}:${machines[3]}`))!.data[0]^=1;
  await expect(f.open().installed(f.driver)).rejects.toThrow('publication-unverified');
});
test('a hub publication before the last box is never accepted as complete',async()=>{
  const order=[...schedule.slice(0,-4),...schedule.slice(-2),...schedule.slice(-4,-2)];
  const f=fixture([],[],order);
  await expect(f.open().installed(f.driver)).rejects.toThrow('publication-unverified');
});
test('the hub installs last but cannot install before the last box verifies',async()=>{
  const [boxVerify,hubInstall,hubVerify]=schedule.slice(-3);
  const order=[...schedule.slice(0,-3),hubInstall,boxVerify,hubVerify];
  const f=fixture([],[],order);
  await expect(f.open().installed(f.driver)).rejects.toThrow('publication-unverified');
});

test('the packaged owner registers exactly the seven conversion jobs against the current worker authority',async()=>{
  const site={role:'hub' as const,machine:hub,root:'/unused',agentDir:'/unused',runDir:'/unused'};
  const spec={run,hub,cut:{mode:'apply'},workers:{[hub]:hash(hub)}};
  const owner={approval:{attempt:run},sites:new Map([[hub,{ctx:{site,stage:{workerSha256:spec.workers[hub]}}}]])};
  const trial={spec,record:{read:async()=>({spec})}};
  const join=physicalJoin(()=>{throw Error('unexpected inventory');});
  expect(join.apply?.conversion).toBeTypeOf('function');
  const conversion=await join.apply!.conversion(...[owner,trial,{}] as unknown as Parameters<NonNullable<typeof join.apply>['conversion']>);
  expect([...conversion.providers.keys()].sort()).toEqual(['db:apply','db:committed','db:distribute','db:export','db:preflight','db:proof','db:repeat']);
  for(const [verb,provider] of conversion.providers){
    const q={verb,run,target:hub,workerSha256:hash('foreign')} as Request;
    await expect(provider.act(site,q)).rejects.toThrow('trial-registry-request');
    await expect(provider.observe(site,q,id(9))).rejects.toThrow('trial-registry-request');
  }
});
