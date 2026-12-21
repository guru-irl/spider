import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {actionId,type Request} from '../deploy-wire';
import * as gate from '../deploy-hub-launch';
import {test,expect} from 'vitest';
import * as journal from '../fleet-driver-journal';
const action='a'.repeat(64);
test('a child can remain in flight across passes and settle after the owner restarts',async()=>{
  expect(journal.observeChild).toBeTypeOf('function');
  const results=['absent','pending','inflight','inflight','orphan'] as const;
  for (const kind of results) {
    const observation=await journal.observeChild(action,async()=>({kind,phase:'act' as const,started:{pid:1,birth:'one'},launch:'possible' as const,reason:'waiting'}),50,100);
    expect(observation).toBeNull();
  }
  const failed={kind:'result',action,outcome:'failed',pin:null,observation:null} as const;
  expect(await journal.observeChild(action,async()=>({kind:'failed',reason:'explicit-failure',result:failed}),100,100)).toEqual(failed);
});
test('a missing child port or timeout is a named hold, not an unknown result',async()=>{
  expect(journal.observeChild).toBeTypeOf('function');
  await expect(journal.observeChild(action,undefined,50,100)).rejects.toThrow('child-port-unavailable');
  for(const kind of ['inflight','pending','absent','unpublished','orphan'] as const) {
    await expect(journal.observeChild(action,async()=>({kind,phase:'act' as const,started:{pid:1,birth:'one'},launch:'possible' as const,reason:'waiting'}),101,100)).rejects.toThrow(`child-${kind}-timeout`);
  }
});

for(const first of ['send','retire'] as const) test(`the durable launch decision survives restart when ${first} wins`,({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),'child-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const run='00000000-0000-4000-8000-000000000001',target='00000000-0000-4000-8000-000000000002';
  mkdirSync(join(root,'roam/deploy/runs',run),{recursive:true,mode:0o700});
  const q:Request={version:1,run,target,nonce:run,parent:action,action:actionId(action,target,'db:settle',action,9),step:'prepare',verb:'db:settle',
    ordinal:9,revision:8,intentAt:1,role:'act',specSha256:action,workerSha256:action,inputsSha256:action,input:{name:'inputs.json',sha256:action,bytes:20}};
  expect(gate.childLaunch(root,q).retire()).toBe('possible');
  gate.childLaunch(root,q).arm();
  if(first==='send') gate.childLaunch(root,q).send();
  const expected=first==='send'?'possible':'never-started';
  expect(gate.childLaunch(root,q).retire()).toBe(expected);
  expect(()=>gate.childLaunch(root,q).send()).toThrow();
  expect(gate.childLaunch(root,q).retire()).toBe(expected);
  expect(()=>gate.childLaunch(root,{...q,revision:9}).retire()).toThrow();
  expect(gate.childLaunch(root,{...q,role:'observe',nonce:target}).retire()).toBe('possible');
});
