import { piSessionId } from "./deploy-session-fixture";
import {expect,test} from 'vitest';
import {publishedAction,publishedLaunch} from '../deploy-published-action';
import type {MigrationState} from '../fleet-migration';
import type {Request} from '../deploy-wire';

const machine='box',session=piSessionId(),action='a'.repeat(64);
function fixture(){
  const spec={run:'run',machines:[machine],workers:{box:'worker'},cut:{mode:'apply',window:{start:1,end:500}}};
  const q={step:'restart',verb:'restart',target:machine,run:spec.run,workerSha256:'worker',specSha256:'spec',role:'act',revision:21,
    intentAt:41,ordinal:2,inputsSha256:'digest',session,action,nonce:'nonce'} as Request;
  const prior={intent:{target:machine,step:'health'},result:{kind:'success'}};
  const row={intent:{step:q.step,target:machine,action,session},revision:q.revision,intentAt:q.intentAt,ordinal:q.ordinal,
    inputsSha256:q.inputsSha256,nonce:q.nonce,result:null as null|{kind:string}};
  const state={spec,specSha256:'spec',progress:{ready:true,converted:true},events:[],firstApply:{},applyIntent:{},outcome:'active',targets:[{target:machine,history:[prior,row]}]};
  const view=state as unknown as MigrationState;
  return {view,state,prior,row,q};
}
test('the v15 restart names exactly its pending actor, then its independent observer',()=>{
  const {view,row,q}=fixture();
  expect(()=>publishedAction(view,machine,q,44)).not.toThrow();
  expect(publishedLaunch(view,machine,session)).toBe(action);
  row.result={kind:'observe'};
  expect(()=>publishedAction(view,machine,{...q,role:'observe',nonce:'other'},44)).not.toThrow();
  expect(()=>publishedAction(view,machine,q,44)).toThrow('published-action-unverified');
  row.result={kind:'success'};
  expect(publishedLaunch(view,machine,session)).toBe(action);
  row.result={kind:'failed'};
  expect(()=>publishedLaunch(view,machine,session)).toThrow('published-action-unverified');
});
test.each(['nonce','inputsSha256','action','session','run','specSha256','workerSha256'] as const)('published restart refuses a changed %s',field=>{
  const {view,q}=fixture();
  expect(()=>publishedAction(view,machine,{...q,[field]:'other'},44)).toThrow('published-action-unverified');
});
test('a ready grant cannot bypass box health, the time limit or a revocation',()=>{
  const {view,q,state,prior}=fixture();
  expect(()=>publishedAction(view,machine,q,500)).toThrow('published-action-unverified');
  prior.result.kind='failed';expect(()=>publishedAction(view,machine,q,44)).toThrow('published-action-unverified');
  prior.result.kind='success';Object.assign(state,{events:[{kind:'revoke-permits'}]});
  expect(()=>publishedAction(view,machine,q,44)).toThrow('published-action-unverified');
});
