import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,test} from 'vitest';
import * as compose from '../deploy-trial-compose';
import type {DeployRoute} from '../deploy-route';
import type {Site} from '../deploy-wire';
import {deployFakes} from './deploy-fakes';
for(const crash of ['lost','partial'] as const) test(`${crash} retirement upload settles by remote digest before reusing the producer`,async ({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),'upload-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const run='11111111-1111-4111-8111-111111111111',machine=deployFakes().site.machine;
  const hubId='00000000-0000-4000-8000-000000000001';
  const hub:Site={machine:hubId,root,agentDir:root,role:'hub',runDir:join(root,'runs')};
  expect(hub.machine).not.toBe(machine);
  mkdirSync(join(hub.runDir,run),{recursive:true,mode:0o700});
  const remote=new Map<string,Buffer>(),reads:string[]=[];
  const route:Pick<DeployRoute,'transfer'>={async transfer(direction,_,action,slot,ref,file){
    expect(slot).toBe('in');
    if (direction==='put') {
      expect(remote.has(action)).toBe(false);
      const data=readFileSync(file);
      remote.set(action,crash==='partial' && !remote.size?data.subarray(0,1):data);
      if(remote.size===1) throw Error('lost reply');
    } else {
      reads.push(action);const data=remote.get(action);if (!data) throw Error('missing');
      writeFileSync(file,data,{flag:'wx',mode:0o600});
    }
  }};
  const data=Buffer.from('approved'),sha=createHash('sha256').update(data).digest('hex');
  expect(compose.uploadRetirement).toBeTypeOf('function');
  const send=()=>compose.uploadRetirement(hub,machine,route,run,'expect.json',sha,data);
  const first=await send();
  expect(remote.get(first.from.action)).toEqual(data);
  expect(remote.size).toBe(crash==='lost'?1:2);
  const n=reads.length;
  expect(await send()).toEqual(first);
  expect(reads.length).toBeGreaterThan(n);
  expect(remote.size).toBe(crash==='lost'?1:2);
});
