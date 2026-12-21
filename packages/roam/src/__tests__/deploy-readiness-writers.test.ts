import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {publishedAdoption} from '../deploy-forward';
import * as census from '../deploy-published-census';
import {canonicalJson,artifactPath,type Request} from '../deploy-wire';
import {setAdmission} from '../deploy-admission';
import {expect,onTestFinished,test,vi} from 'vitest';
import {deployFakes} from './deploy-fakes';
import * as processes from '../deploy-processes';
import * as writers from '../deploy-ledger-writers';
import {trialReadinessSample} from '../deploy-site-bootstrap';
import {publishedReadinessSample} from '../deploy-published-readiness';
import {readinessForHead} from '../deploy-site-handlers';
import type {PreStopScope} from '../deploy-trial-authority';
import type {RetainedSite} from '../deploy-site-record';

function fixture(published:boolean,foreign:boolean,local=deployFakes().site){
  const site=local,{machine,root}=site,uid=501,boot='boot',sha='a'.repeat(64);
  const sources:processes.KnownProcessSources={identity:()=>({machineId:machine,role:site.role}),boot:async()=>boot,uid:()=>uid,
    jobs:async()=>[],probe:async()=>({kind:'absent'}),presence:async()=>[],locks:async()=>[],pending:async()=>[],
    candidates:async()=>foreign?[{kind:'pi',pid:5411,birth:'other',uid}]:[],feed:async()=>0,inspect:async()=>null,
    executable:async()=>null,uidOf:async()=>null,terminal:async()=>null,home:async()=>null,holders:async()=>[],
    activity:async()=>({busy:[],unknown:0,details:[]}),detached:async()=>({busy:[],unknown:0,details:[]})};
  const raw=()=>processes.observeKnownProcesses(site,[],sources);
  const former={machine,stores:[`${root}/spider.db`],state:[`${root}/roam/journal.db`],transcripts:[]};
  const basis={authority:{},roots:[root],transcriptRoots:[],sessions:[],former,reobserve:async()=>former} as unknown as PreStopScope;
  const io:writers.WriterIO={snapshot:raw,former:basis.reobserve,holders:async()=>new Map(),argv:async()=>[],
    table:async()=>`5301 1 5301 ${uid} unrelated`,descriptors:async()=>[],
    probe:async()=>({uid,boot,birth:'one',executable:sha,path:'/usr/bin/unrelated'}),
    evidence:async()=>({claims:[],panes:[],groups:[],openSessions:[],files:[...former.stores,...former.state].map((path,i)=>({path,dev:1n,ino:BigInt(i+1)})),
      runs:[],homes:[],bindings:[],feeds:[],sockets:[],pins:[],residents:[]})};
  const spec={cut:{mode:published?'apply':'trial'},workers:{[machine]:sha},settings:{[machine]:sha},authoritySha256:sha,scopeSha256:sha};
  const entry={intent:{step:'install',action:sha},result:{kind:'success'}};
  const state={spec,targets:[{target:machine,history:published?[entry]:[]}],specSha256:sha,revision:4,progress:{converted:published},firstApply:{},applyIntent:{}};
  const record={site,state,current:async()=>state,sessions:[],approved:spec,discovery:{roots:[root]}} as unknown as RetainedSite;
  const read=async(installed:boolean)=>{
    expect(installed).toBe(published);
    const {sample,homes}=installed?await publishedReadinessSample(record,basis,'closed'):await trialReadinessSample(record,site,basis);
    return {machine,specSha256:sha,revision:4,at:1,stage:null,workerSha256:sha,settingsSha256:sha,authoritySha256:sha,scopeSha256:sha,
      homes,busy:sample.busy,compatible:sample.unknown===0,reserved:true,inhibited:true,routerHandoff:true,reloadDrain:true};
  };
  return {raw,io,record,basis,read:()=>readinessForHead(record,()=>read(false),()=>read(true))};
}

for(const path of ['trial','published'])test.each([false,true])(`${path} readiness reconciles real process diagnostics (foreign Pi: %s)`,async foreign=>{
  const f=fixture(path==='published',foreign),first=await f.raw();
  expect(first.unknown).toBe(foreign?2:1);
  expect(first.unknownWriters).toEqual([{kind:'inventory-incomplete'},...foreign?[{kind:'pi',pid:5411,birth:'other'}]:[]]);
  const legacy=vi.spyOn(processes,'observeTrialProcesses').mockImplementation(f.raw);
  const installed=vi.spyOn(processes,'observeProcesses').mockImplementation(f.raw);
  const os=vi.spyOn(writers,'writerIO').mockReturnValue(f.io);
  try{
    if(foreign)await expect(f.read()).rejects.toThrow('readiness-owner');
    else await expect(f.read()).resolves.toMatchObject({compatible:true,homes:[]});
  }finally{os.mockRestore();installed.mockRestore();legacy.mockRestore();}
});

for(const step of ['restart','adoption'] as const)test.each([false,true])(`empty box ${step} needs two reconciled samples (unowned Pi on closing read: %s)`,async changed=>{
  const root=mkdtempSync(join(tmpdir(),'ready-writers-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const site={...deployFakes().site,root,agentDir:join(root,'agent'),runDir:join(root,'runs')};
  const initial=fixture(true,false,site),last=fixture(true,changed,site);
  const hash=(text:string)=>createHash('sha256').update(text).digest('hex');
  const run='00000000-0000-4000-8000-000000000001',action=hash(step),nonce='00000000-0000-4000-8000-000000000002';
  const from={run,action:hash('roster'),slot:'act'};
  const ref=(name:string,value:unknown)=>{
    const bytes=canonicalJson(value);
    writeFileSync(artifactPath(site,run,from.action,from.slot,name),bytes,{mode:0o600});
    return {from,artifact:{name,bytes:Buffer.byteLength(bytes),sha256:hash(bytes)}};
  };
  for(const directory of [join(root,'roam'),site.agentDir,join(site.runDir,run,from.action,'act'),join(site.runDir,run,action,'inputs'),
    join(site.runDir,run,action,`observe-${nonce.replaceAll('-','')}`)])mkdirSync(directory,{mode:0o700,recursive:true});
  writeFileSync(join(root,'roam','config.json'),'{}',{mode:0o600});
  const settings=join(site.agentDir,'settings.json');writeFileSync(settings,'{}',{mode:0o600});
  await setAdmission(root,run,'roster');
  const writersRef=ref('writers.json',{version:1,auxiliaries:[]});
  const roster=ref('roster.json',{sessions:[],jobs:[],external:{},writers:writersRef.artifact,busy:[]});
  const bytes=canonicalJson({version:1,generation:0,strictness:'migration',mode:'final',launch:null,adopted:[],roster,writers:writersRef,
    pi:'/bin/pi',build:'abcdef12@2026-12-01T00:00:00.000Z v1.2.3',settings:{path:settings,sha256:hash('{}')},brokerSha256:hash('broker')});
  writeFileSync(artifactPath(site,run,action,'inputs','inputs.json'),bytes,{mode:0o600});
  const q={run,action,nonce,role:'observe',target:site.machine,step,verb:step,inputsSha256:hash(bytes),revision:2,specSha256:hash('spec')} as Request;
  let count=0;
  const sample=vi.spyOn(census,'publishedCensus').mockImplementation(async()=>{
    const f=++count===1?initial:last;
    const snapshot=await writers.observeLedgerWriters(site,[],f.basis,f.io);
    return {snapshot} as census.PublishedView;
  });
  const raw=vi.spyOn(processes,'observeProcesses').mockImplementation(initial.raw);
  try{
    const provider=publishedAdoption(initial.record,site,initial.basis,q);
    const observed=provider.observe(site,q,nonce);
    if(changed)await expect(observed).rejects.toThrow('health-failed');
    else await expect(observed).resolves.toMatchObject({facts:{homes:[]}});
    expect(count).toBe(2);
  }finally{raw.mockRestore();sample.mockRestore();}
});
