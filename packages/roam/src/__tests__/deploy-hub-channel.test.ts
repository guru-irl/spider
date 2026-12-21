import {mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,expect} from 'vitest';
import {deployFakes} from './deploy-fakes';
import {digest,encode,hubChannel,type EnrollmentReader} from '../deploy-hub-channel';
import type {OwnerDeployment} from '../deploy-compose';
import type {MigrationSpec} from '../fleet-migration';
import type {SnapshotFacts} from '../deploy-snapshot';
import type {trialControl} from '../deploy-route';
import {retainTrialDelivery} from '../deploy-job';
import {sessionDigest} from '../deploy-preflight';
import type {TrialInputs} from '../deploy-wire';

test('eight site deliveries survive a lost ack without trusting a substituted cursor',async ({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),'channel-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const id=(i:number)=>`00000000-0000-4000-8000-${String(i).padStart(12,'0')}`;
  const machines=Array.from({length:8},(_,i)=>id(i+1)),hub=machines[0],run=id(9);
  const spec={hub,machines,run} as unknown as MigrationSpec,archive=join(root,'bundle');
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
  const owner={archive,sites,retained:{scope:{}},approval:{manifestSha256:digest(encode(manifest))}} as unknown as OwnerDeployment;
  const facts=Object.fromEntries(machines.map(m=>[m,{sessions:[],rosterSha256:sessionDigest([])}])) as unknown as Record<string,SnapshotFacts>;
  const docs:EnrollmentReader=async site=>({approved:{managers:{route:{coreId:site.machine,socket:'/fixture'},expected:{},owner:{}},roots:{},installed:{},readiness:{}},current:{}});
  let lost=true;
  const send=(async (_:OwnerDeployment,m:string,verb:string,input:TrialInputs['deliver'])=>{
    expect(verb).toBe('deliver');
    const result=await retainTrialDelivery(join(sites.get(m)!.ctx.site.runDir,run,'site'),input);
    if(lost){lost=false;throw Error('lost-reply');}
    return result;
  }) as typeof trialControl;
  const open=()=>hubChannel(owner,spec,facts,docs,send);
  await expect(open().deliver(hub,0)).rejects.toThrow('lost-reply');
  for(const m of machines){
    const head=await open().deliver(m,0);
    const saved=JSON.parse(readFileSync(join(sites.get(m)!.ctx.site.runDir,run,'site','log.json'),'utf8'));
    expect(saved).toMatchObject({seq:0,digest:head,prev:null,log});
    expect(await open().deliver(m,0)).toBe(head);
  }
  const cursor=join(dir,'deliveries',hub,'cursor.json');
  save(cursor,{...JSON.parse(readFileSync(cursor,'utf8')),head:'f'.repeat(64)});
  await expect(open().deliver(hub,0)).rejects.toThrow('head-fork');
  await expect(open().deliver(machines[1],1)).rejects.toThrow('head-stale');
});
