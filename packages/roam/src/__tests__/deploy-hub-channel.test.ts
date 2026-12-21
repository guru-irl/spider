import {mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,expect} from 'vitest';
import {deployFakes} from './deploy-fakes';
import * as enrollment from '../deploy-hub-enrollment';
import {installedJobSource} from '../deploy-hub-install';
import {digest,encode,hubChannel,type EnrollmentReader} from '../deploy-hub-channel';
import type {OwnerDeployment} from '../deploy-compose';
import type {MigrationSpec} from '../fleet-migration';
import type {SnapshotFacts} from '../deploy-snapshot';
import type {trialControl} from '../deploy-route';
import {retainTrialDelivery} from '../deploy-job';
import {sessionDigest} from '../deploy-preflight';
import type {TrialInputs} from '../deploy-wire';

test('missing physical site bindings refuse before opening any worker slot',()=>{
  expect(()=>installedJobSource(deployFakes().site,'00000000-0000-4000-8000-000000000009')).toThrow('trial-site-bindings-missing');
});

test('retained selection is read by approved digest only',async({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),'selection-')),dir=join(root,'roam/deploy/cut-inputs');
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(dir,{recursive:true,mode:0o700});
  const approved={expect:encode([{kind:'stub-store'}]),protect:Buffer.from('protected')};
  const pins={expectSha256:digest(approved.expect),protectSha256:digest(approved.protect)};
  const path=join(dir,`${pins.expectSha256}.json`);
  writeFileSync(path,approved.expect,{mode:0o600});writeFileSync(join(dir,`${pins.protectSha256}.txt`),approved.protect,{mode:0o600});
  expect(await enrollment.retainedSelection(root,pins)).toEqual(approved);
  writeFileSync(path,'[]');
  await expect(enrollment.retainedSelection(root,pins)).rejects.toThrow('selection-drift');
});

for(const mode of ['trial','apply'])test(`eight ${mode} deliveries survive a lost ack without trusting a substituted cursor`,async ({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),'channel-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const id=(i:number)=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
  const machines=Array.from({length:8},(_,i)=>id(i+1)),hub=machines[0],run=id(9);
  const spec={hub,machines,run,cut:{mode,old:Object.fromEntries(machines.map(m=>[m,'a'.repeat(64)]))}} as unknown as MigrationSpec,archive=join(root,'bundle');
  const save=(file:string,value:unknown)=>writeFileSync(file,encode(value),{mode:0o600});
  const manifest={machine:hub};save(`${archive}.deploy.json`,manifest);
  const sites=new Map(machines.map(machine=>{
    const f=deployFakes(),runDir=join(root,machine,'runs');
    mkdirSync(join(runDir,run,'site'),{mode:0o700,recursive:true});
    return [machine,{core:machine,ctx:{site:{...f.site,machine,runDir}},route:machine===hub?null:f.route}];
  }));
  const dir=join(sites.get(hub)!.ctx.site.runDir,run);
  const log={spec,specSha256:digest(encode(spec)),revision:0,journal:[]};
  save(join(dir,'spec.json'),spec);save(join(dir,'fleet.json'),log);
  const platforms=Buffer.from('{"version":1}\n');
  const owner={archive,sites,retained:{scope:{}},apply:{operation:'migration'},approval:{manifestSha256:digest(encode(manifest)),platformsSha256:digest(platforms)}} as unknown as OwnerDeployment;
  const facts=Object.fromEntries(machines.map(m=>[m,{sessions:[],rosterSha256:sessionDigest([])}])) as unknown as Record<string,SnapshotFacts>;
  const docs:EnrollmentReader=async site=>({approved:{installedBuilds:[],managers:{route:{coreId:site.machine,socket:'/fixture'},platform:'linux',uid:501,listed:[],units:[]},roots:{},installed:{treeSha256:'a'.repeat(64)},readiness:{},staticInspection:{},shim:{}},current:{}});
  let lost=true;const recoveries:TrialInputs['recover-manager'][]=[];
  const send=(async (_:OwnerDeployment,m:string,verb:string,input:TrialInputs['deliver']|TrialInputs['recover-manager'])=>{
    if(verb==='recover-manager'){
      recoveries.push(input as TrialInputs['recover-manager']);
      return recoveries.length===1?{status:'held',reason:'manager-recovery-after-latch'}:{status:'recovered'};
    }
    expect(verb).toBe('deliver');
    const delivery=input as TrialInputs['deliver'];
    expect(JSON.parse(delivery.approved).documents.platforms).toBe(mode==='apply'?platforms.toString():undefined);
    const result=await retainTrialDelivery(join(sites.get(m)!.ctx.site.runDir,run,'site'),delivery);
    if(lost){lost=false;throw Error('lost-reply');}
    return result;
  }) as typeof trialControl;
  const changed:EnrollmentReader=async (site,log)=>{
    const result=await docs(site,log);
    result.approved.installed={treeSha256:'b'.repeat(64)};
    return result;
  };
  await expect(hubChannel(owner,spec,facts,changed,send).deliver(hub,0)).rejects.toThrow('installed-pin-mismatch');
  const open=()=>hubChannel(owner,spec,facts,docs,send);
  if(mode==='apply'){
    writeFileSync(`${archive}.deploy.platforms.json`,'{}',{mode:0o600});
    await expect(open().deliver(hub,0)).rejects.toThrow('platforms-mismatch');
    writeFileSync(`${archive}.deploy.platforms.json`,platforms);
  }
  await expect(open().deliver(hub,0)).rejects.toThrow('lost-reply');
  for(const m of machines){
    const head=await open().deliver(m,0);
    const saved=JSON.parse(readFileSync(join(sites.get(m)!.ctx.site.runDir,run,'site','log.json'),'utf8'));
    expect(saved).toMatchObject({seq:0,digest:head,prev:null,log});
    expect(await open().deliver(m,0)).toBe(head);
  }
  const state={specSha256:digest(encode(spec)),revision:0} as import('../fleet-migration').MigrationState;
  const actor=await open().target(state,sites.get(hub)! as unknown as import('../deploy-compose').ComposedSite);
  expect(actor.recoverManager).toBeTypeOf('function');
  await expect(actor.recoverManager!()).rejects.toThrow('manager-recovery-after-latch');
  expect(await actor.recoverManager!()).toBe('recovered');
  expect(recoveries[0].head).toBe(recoveries[1].head);expect(recoveries[0].nonce).not.toBe(recoveries[1].nonce);
  const cursor=join(dir,'deliveries',hub,'cursor.json');
  save(cursor,{...JSON.parse(readFileSync(cursor,'utf8')),head:'f'.repeat(64)});
  await expect(open().deliver(hub,0)).rejects.toThrow('head-fork');
  await expect(open().deliver(machines[1],1)).rejects.toThrow('head-stale');
});
