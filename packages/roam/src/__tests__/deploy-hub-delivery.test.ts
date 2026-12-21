import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,statSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,expect,type TestContext} from 'vitest';
import * as jobs from '../deploy-job';
import {canonicalJson} from '../deploy-wire';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
function fixture(ctx:TestContext){
  const root=mkdtempSync(join(tmpdir(),'head-'));
  ctx.onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'site');mkdirSync(dir,{mode:0o700});
  const approved=canonicalJson({spec:{run:'a'},documents:{}});
  function input(seq:number,prev:string|null,n=seq,approval=approved){
    const body={seq,prev,approvedSha256:hash(approval),log:{revision:n},documents:{}};
    const head={seq,prev,digest:hash(canonicalJson(body))};
    return {head,approved:approval,log:canonicalJson({...body,digest:head.digest})};
  }
  return {dir,input};
}
test('write-once approval and monotonic delivery reject forks, rollbacks and stale requests',async ctx=>{
  const {dir,input}=fixture(ctx);
  expect(jobs.retainTrialDelivery).toBeTypeOf('function');
  const first=input(0,null),second=input(1,first.head.digest);
  await jobs.retainTrialDelivery(dir,first);
  const file=join(dir,'approved.json'),st=statSync(file);
  expect(st.mode&0o777).toBe(0o600);
  await jobs.retainTrialDelivery(dir,first);
  await jobs.retainTrialDelivery(dir,second);
  expect(statSync(file).ino).toBe(st.ino);
  expect(readFileSync(file,'utf8')).toBe(first.approved);
  expect(()=>jobs.requireTrialHead(dir,first.head.digest)).toThrow();
  expect(()=>jobs.requireTrialHead(dir,second.head.digest)).not.toThrow();
  for (const bad of [first,input(1,first.head.digest,9),input(2,first.head.digest),input(3,second.head.digest),input(2,second.head.digest,2,'{}')])
    await expect(jobs.retainTrialDelivery(dir,bad)).rejects.toThrow();
  expect(readFileSync(join(dir,'log.json'),'utf8')).toBe(second.log);
});
for(const boundary of ['approval','log'] as const) test(`replaying delivery after interruption at ${boundary} is idempotent`,async ctx=>{
  const {dir,input}=fixture(ctx),first=input(0,null);
  await expect(jobs.retainTrialDelivery(dir,first,step=>{if (step===boundary) throw Error('interrupted');})).rejects.toThrow('interrupted');
  await jobs.retainTrialDelivery(dir,first);
  expect(()=>jobs.requireTrialHead(dir,first.head.digest)).not.toThrow();
});
