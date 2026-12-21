import {expect,test,vi} from 'vitest';
import {deployFakes} from './deploy-fakes';
import * as processes from '../deploy-processes';
import * as writers from '../deploy-ledger-writers';
import {trialReadinessSample} from '../deploy-site-bootstrap';
import {publishedReadinessSample} from '../deploy-published-readiness';
import {readinessForHead} from '../deploy-site-handlers';
import type {PreStopScope} from '../deploy-trial-authority';
import type {RetainedSite} from '../deploy-site-record';

function fixture(published:boolean,foreign:boolean){
  const {site}=deployFakes(),{machine,root}=site,uid=501,boot='boot',sha='a'.repeat(64);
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
  return {raw,io,read:()=>readinessForHead(record,()=>read(false),()=>read(true))};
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
    expect(os).toHaveBeenCalledOnce();
  }finally{os.mockRestore();installed.mockRestore();legacy.mockRestore();}
});
