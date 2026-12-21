import {test,expect} from 'vitest';
import {publishedWriterPins} from '../deploy-published-writers';
import type {WriterSnapshot} from '../deploy-writer-enrollment';

const pin={pid:1,birth:'before',uid:1,boot:'boot',path:'/node',executable:'a'.repeat(64),argvSha256:'b'.repeat(64),role:'owner' as const};
const baseline:WriterSnapshot={formerWritersSha256:'c'.repeat(64),pins:[pin,{...pin,pid:2,role:'service'},{...pin,pid:3,role:'broker'}]};
const current:WriterSnapshot={...baseline,pins:baseline.pins.map(p=>({...p,pid:p.pid+10,birth:'after',argvSha256:'d'.repeat(64)}))};
const owners=[{pid:11,birth:'after'}],service={pid:12,birth:'after'},broker={pid:13,birth:'after',boot:pin.boot,version:1,sha256:'e'.repeat(64)};
test('a changed broker and service command require fresh independent identities after publication',()=>{
  expect(publishedWriterPins(baseline,current,owners,service,broker,broker.sha256)).toEqual(current.pins);
});
test.each(['service','owner','broker','unknown child','boot','executable','reused pid','source set','stale marker'] as const)('refuses a changed %s in a published writer census',reason=>{
  const next=structuredClone(current),marker={...broker};
  if(reason==='owner')next.pins[0].birth='changed';
  if(reason==='service')next.pins[1].birth='changed';
  if(reason==='broker')next.pins[2].birth='changed';
  if(reason==='unknown child')next.pins.push({...pin,role:'child',pid:40});
  if(reason==='boot')next.pins[2].boot='changed';
  if(reason==='executable')next.pins[1].executable='e'.repeat(64);
  if(reason==='reused pid')next.pins[2].pid=3;
  if(reason==='source set')next.formerWritersSha256='d'.repeat(64);
  if(reason==='stale marker')marker.sha256='b'.repeat(64);
  expect(()=>publishedWriterPins(baseline,next,owners,service,marker,broker.sha256)).toThrow('published-writer-unverified');
});
