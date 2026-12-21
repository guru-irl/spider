import { piSessionId } from "./deploy-session-fixture";
import {expect,it} from 'vitest';
import {observeLoaderExclusion,type ExclusionReads} from '../deploy-loader-exclusion';
const sha='e'.repeat(64);
function fixture(){
  const state={open:false,missing:false,extra:false,restarters:false,probes:0};
  const reads:ExclusionReads={
    async admission(){return {state:'valid',mode:state.open?'normal':'closed',generation:17,run:'run'};},
    stops(){return state.missing?[]:[{session:piSessionId(1),receiptSha256:sha}];},
    async restarters(){return state.restarters?null:sha;},
    async census(){state.probes++;return {boot:'boot',worker:{pid:1,birth:'w'},processes:state.extra?[{pid:2,birth:'x',command:'pi'}]:[]};},
  };
  const sample=()=>observeLoaderExclusion('run',17,[piSessionId(1)],reads);
  return {state,sample};
}
it('binds all stop receipts, admission, a double process sample and fresh inhibition',async()=>{
  const f=fixture(),receipt=await f.sample();
  expect(receipt).toEqual({admissionGeneration:17,stopReceiptsSha256:expect.stringMatching(/^[a-f0-9]{64}$/),
    censusSha256:expect.stringMatching(/^[a-f0-9]{64}$/),restartersSha256:sha});expect(f.state.probes).toBe(2);
});
it.each(['open','missing','extra','restarters'] as const)('holds activation when %s invalidates exclusion',async key=>{
  const f=fixture();f.state[key]=true;await expect(f.sample()).rejects.toThrow('loader-exclusion');
});
