import {expect,test} from 'vitest';
import * as wire from '../deploy-wire';
import type {MachineId} from '@spider/db-core/roam/types';
const run='11111111-1111-4111-8111-111111111111',machine='22222222-2222-4222-8222-222222222222' as MachineId;
const head='a'.repeat(64),action='b'.repeat(64),slot='act',root=action;
const ref={from:{run,action,slot},artifact:{name:'trial.json',sha256:head,bytes:5}},pin={machine,ref};
const cases={
  deliver:[{head:{seq:0,prev:null,digest:head},approved:'{}',log:'{}'},{head}],
  refresh:[{head,kind:'permit',pin},{kind:'permit',pin}],
  revoke:[{head},{revoked:true}],
  roster:[{head},{sessions:[]}],
  settle:[{head,root},{pending:0,syncRevoked:true,launchesRevoked:true}],
  dispatch:[{head,root,operation:{step:'resume'}},pin],
  attest:[{head,root,receipt:ref,data:'hello'},{kind:'proof',role:'restored',pin,observation:{...ref,from:{run,action,slot:`observe-${'a'.repeat(32)}`}},expiresAt:100}],
} as const;
const bytes=(v:unknown)=>Buffer.from(wire.canonicalJson(v));
test.each(Object.keys(cases) as (keyof typeof cases)[])('strict %s request, inputs and result',verb=>{
  expect(wire.parseTrialRequest).toBeTypeOf('function');
  const request={run,action,slot,verb,inputsSha256:head};
  expect(wire.parseTrialRequest(bytes(request))).toEqual(request);
  expect(()=>wire.parseTrialRequest(bytes({...request,extra:0}))).toThrow();
  expect(()=>wire.parseTrialRequest(bytes({...request,verb:'shell'}))).toThrow();
  const [input,output]=cases[verb];
  expect(wire.parseTrialInput(verb,bytes(input))).toEqual(input);
  expect(wire.parseTrialOutput(verb,bytes(output))).toEqual(output);
  expect(()=>wire.parseTrialInput(verb,bytes({...input,extra:0}))).toThrow();
  expect(()=>wire.parseTrialOutput(verb,bytes({...output,extra:0}))).toThrow();
});

test.each(['sync-status','handler','cohort'])('requires an exact journal source for %s readback',kind=>{
  const input={head,kind,source:pin,nonce:run},output={kind,pin};
  expect(wire.parseTrialInput('refresh',bytes(input))).toEqual(input);
  expect(wire.parseTrialOutput('refresh',bytes(output))).toEqual(output);
  expect(()=>wire.parseTrialInput('refresh',bytes({...input,source:null}))).toThrow();
  expect(()=>wire.parseTrialInput('refresh',bytes({...input,windows:[]}))).toThrow();
});

test('interrupted pause settlement accepts an action, not a caller supplied outcome',()=>{
  const kind='interrupted-pause',input={head,kind,action,nonce:run};
  expect(wire.parseTrialInput('refresh',bytes(input))).toEqual(input);
  expect(wire.parseTrialOutput('refresh',bytes({kind,pin}))).toEqual({kind,pin});
  expect(()=>wire.parseTrialInput('refresh',bytes({...input,outcome:'failed'}))).toThrow();
});

test('a core restart is a typed refusal, never a cold proof or free-form worker text',()=>{
  const hold={kind:'cold-hold',reason:'herdr-core-restarted'};
  expect(wire.parseTrialOutput('refresh',bytes(hold))).toEqual(hold);
  expect(()=>wire.parseTrialOutput('refresh',bytes({...hold,pin}))).toThrow();
  expect(()=>wire.parseTrialOutput('refresh',bytes({...hold,reason:'untrusted'}))).toThrow();
});

test('a broker refusal crosses restore dispatch by name and never counts as a launch pin',()=>{
  const hold={kind:'broker-hold',reason:'v14-broker-silent'};
  expect(()=>wire.parseTrialOutput('dispatch',bytes(hold))).toThrow('v14-broker-silent');
  expect(()=>wire.parseTrialOutput('dispatch',bytes({...hold,pin}))).not.toThrow('v14-broker-silent');
  expect(()=>wire.parseTrialOutput('dispatch',bytes({...hold,reason:'untrusted'}))).not.toThrow('untrusted');
  expect(()=>wire.parseTrialOutput('roster',bytes(hold))).not.toThrow('v14-broker-silent');
});
