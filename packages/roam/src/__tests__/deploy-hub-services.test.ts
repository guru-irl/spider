import {createHash} from 'node:crypto';
import {canonicalJson} from '../deploy-wire';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,expect} from 'vitest';
import {deployFakes} from './deploy-fakes';
import {hubServices} from '../deploy-hub-services';
import type {MigrationState} from '../fleet-migration';
import type {Driver,Pin} from '../deploy-migration';
import type {SitePorts} from '../deploy-site';

const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
test('a reopened ready grant checks the prior service receipt against the live identity before granting resume',async({onTestFinished})=>{
  const runDir=mkdtempSync(join(tmpdir(),'services-')),run=id(1),machine=id(2),root='a'.repeat(64),specSha256='b'.repeat(64);
  onTestFinished(()=>rmSync(runDir,{recursive:true,force:true}));
  const hub={...deployFakes().site,role:'hub' as const,machine,runDir};
  mkdirSync(join(runDir,run),{mode:0o700});
  const state={outcome:'active',specSha256,revision:33,firstApply:{},applyIntent:{plan:'c'.repeat(64)},events:[],
    spec:{hub:machine,machines:[machine],generations:{[machine]:4},run,cut:{mode:'apply'}},progress:{converted:true,ready:false},
    roots:[{intent:{target:machine,step:'ready',action:root},revision:33,result:null as object|null}]};
  const pins:Pin[]=[{machine,ref:{from:{run,action:'d'.repeat(64),slot:'act'},artifact:{name:'installed.json',sha256:'e'.repeat(64),bytes:1}}}];
  const start={version:1 as const,pid:15,birth:'original',grantSha256:'f'.repeat(64)};
  const events:string[]=[];
  const open=()=>hubServices(hub,{read:async()=>state as unknown as MigrationState},{
    async activateLoaders(){events.push('activate');},
    async services(target,action,mode,revision){
      expect([target,action,revision]).toEqual([machine,root,state.revision]);events.push(mode);return {...start};
    },
  });
  const d={run:{specSha256}} as Driver;
  const first=open();await first.ready.activateLoaders(d,pins);await first.ready.resumeServices(d);
  const retry=open();expect(await retry.ready.activated!(d,pins)).toBe(true);
  await retry.ready.resumeServices(d);await retry.ready.verifyRestrictedServices(d);
  const changed=structuredClone(pins);changed[0].ref.artifact.sha256='0'.repeat(64);
  await expect(open().ready.activated!(d,changed)).rejects.toThrow('restricted-service-conflict');
  state.progress.ready=true;state.revision++;state.roots[0].result={kind:'success'};
  const grant=()=>open().inputs(...[d.run,{step:'resume',target:machine},{}] as Parameters<SitePorts['serviceInputs']>);
  await expect(grant()).resolves.toEqual({version:1,run,machine,root,generation:4,start});
  const finish=()=>open().inputs(...[d.run,{step:'finish',target:machine},{}] as Parameters<SitePorts['serviceInputs']>);
  const receipt={version:1,run,machine,root,generation:4,start};
  const inputsSha256=createHash('sha256').update(canonicalJson(receipt)).digest('hex');
  const success=(step:string,session?:string)=>({intent:{step,session,target:machine,action:'0'.repeat(64)},inputsSha256,result:{kind:'success',digest:'1'.repeat(64)}});
  const history=[success('resume'),success('health')];
  Object.assign(state,{targets:[{target:machine,history}]});Object.assign(state.spec,{homes:[]});
  await expect(finish()).rejects.toThrow('finish-unverified');
  history.push(success('adoption'));
  await expect(finish()).resolves.toEqual({...receipt,step:'finish',adoptions:['1'.repeat(64)]});
  const firstAdoption=success('adoption',id(3)),secondAdoption=success('adoption',id(4));
  Object.assign(state.spec,{homes:[id(3),id(4)].map(sessionId=>({machine,sessionId}))});
  history.splice(2,1,firstAdoption,secondAdoption);
  await expect(finish()).resolves.toMatchObject({adoptions:['1'.repeat(64),'1'.repeat(64)]});
  history.push(firstAdoption);
  await expect(finish()).rejects.toThrow('finish-unverified');
  history.pop();
  history[3]=firstAdoption;
  await expect(finish()).rejects.toThrow('finish-unverified');
  history[3]=secondAdoption;
  history[0].inputsSha256='a'.repeat(64);
  await expect(finish()).rejects.toThrow('finish-unverified');
  start.birth='reused';
  await expect(grant()).rejects.toThrow('restricted-service-replaced');
  expect(events).toEqual(['activate','start','verify','verify','verify','verify']);
});
