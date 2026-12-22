import {expect,it} from 'vitest';
import {canonicalJson,parseTrialInput,parseTrialOutput,type TrialVerb} from '../deploy-wire';
const encoded=(value:unknown)=>Buffer.from(canonicalJson(value));
const verb='recover-manager' as TrialVerb,head='a'.repeat(64),nonce='00000000-0000-4000-8000-000000000001';
it('accepts a head-bound, uniquely retryable manager recovery request',()=>{
  expect(parseTrialInput(verb,encoded({head,nonce}))).toEqual({head,nonce});
  expect(()=>parseTrialInput(verb,encoded({head,nonce,extra:true}))).toThrow();
  expect(()=>parseTrialInput(verb,encoded({head,nonce:'bad'}))).toThrow();
});
it('preserves a named pre-latch recovery hold across the control boundary',()=>{
  const held={status:'held',reason:'manager-recovery-after-latch'};
  expect(parseTrialOutput(verb,encoded(held))).toEqual(held);
  expect(parseTrialOutput(verb,encoded({status:'recovered'}))).toEqual({status:'recovered'});
  expect(()=>parseTrialOutput(verb,encoded({status:'held',reason:'arbitrary'}))).toThrow();
});
