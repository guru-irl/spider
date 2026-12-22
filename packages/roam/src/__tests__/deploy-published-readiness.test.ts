import { piSessionId } from "./deploy-session-fixture";
import {expect,it,vi} from 'vitest';
import {deployFakes} from './deploy-fakes';
import {readinessForHead} from '../deploy-site-handlers';
import * as services from '../deploy-restricted-service';
import * as roster from '../deploy-published-census';
import type {Home} from '../fleet-record';
import type {InstallInputs} from '../deploy-box';
import type {PreStopScope} from '../deploy-trial-authority';
import {publishedBarrier,publishedReadiness} from '../deploy-published-readiness';
import type {RetainedSite} from '../deploy-site-record';
import type {SiteReadiness} from '../deploy-preflight';

function fixture(){
  const {site}=deployFakes(),machine=site.machine,sha='a'.repeat(64),action='b'.repeat(64);
  const spec={cut:{mode:'apply'},workers:{[machine]:sha},settings:{[machine]:sha},authoritySha256:sha,scopeSha256:sha};
  const state={spec,specSha256:sha,revision:4,firstApply:{},applyIntent:{},progress:{converted:true},
    targets:[{target:machine,history:[{intent:{step:'install',action},result:{kind:'success',digest:sha}}]}]};
  const current=vi.fn(async()=>state),record={site,state,approved:spec,current} as unknown as RetainedSite;
  const row:SiteReadiness={machine,specSha256:sha,workerSha256:sha,settingsSha256:sha,authoritySha256:sha,scopeSha256:sha,
    revision:4,at:100,stage:null,homes:[],busy:[],compatible:true,reserved:true,inhibited:true,routerHandoff:true,reloadDrain:true};
  return {record,row,action,state,current};
}

it('uses the successful local install and never falls back to the old release after publication',async()=>{
  const {record,row,action,state}=fixture(),legacy=vi.fn(async()=>row),published=vi.fn(async()=>row);
  await expect(readinessForHead(record,legacy,published)).resolves.toEqual(row);
  expect(published).toHaveBeenCalledWith(record,action);
  await expect(readinessForHead(record,legacy,undefined)).rejects.toThrow('apply-readiness-missing');
  published.mockResolvedValueOnce({...row,revision:3});
  await expect(readinessForHead(record,legacy,published)).rejects.toThrow('apply-readiness-mismatch');
  published.mockRejectedValueOnce(Error('pointer-drift'));
  await expect(readinessForHead(record,legacy,published)).rejects.toThrow('pointer-drift');
  expect(legacy).not.toHaveBeenCalled();
  state.targets[0].history=[];
  await expect(readinessForHead(record,legacy,published)).resolves.toEqual(row);
  expect(legacy).toHaveBeenCalledOnce();
});

it('refuses another action or head before opening any installed package',async()=>{
  const {record,action,current,state}=fixture();
  await expect(publishedReadiness(record,'c'.repeat(64))).rejects.toThrow('apply-install-action');
  current.mockResolvedValueOnce({...state,revision:5});
  await expect(publishedReadiness(record,action)).rejects.toThrow('apply-install-head');
});

function barrier(){
  const {record}=fixture(),run='trial',machine=record.site.machine,root='c'.repeat(64);
  const home:Home={sessionId:piSessionId(),role:'router',build:'before',epoch:1,machine,owner:null};
  const start={version:1 as const,pid:340,birth:'live',grantSha256:'a'.repeat(64)};
  const ready={intent:{step:'ready',action:root},result:{kind:'success'}};
  Object.assign(record,{run,sessions:[{home}]});
  Object.assign(record.state,{roots:[ready],events:[],outcome:'active'});
  Object.assign(record.state.progress,{ready:true});
  const publication={inhibition:{prior:{from:{run}},journal:{from:{run}}}} as unknown as InstallInputs;
  const basis={} as PreStopScope;
  return {record,home,root,start,ready,publication,basis};
}

it('the stopped router can progress only while the ready service still verifies',async()=>{
  const {record,home,root,start,publication,basis}=barrier();
  const verify=vi.spyOn(services,'restrictedService').mockResolvedValue({start,job:{active:true,pid:start.pid,birth:start.birth}} as Awaited<ReturnType<typeof services.restrictedService>>);
  try{
    const sample=()=>publishedBarrier(record,'services',[home],publication,basis);
    await expect(sample()).resolves.toEqual({inhibited:true,routerHandoff:true});
    expect(verify).toHaveBeenCalledWith(record,record.site,root,'verify');
    verify.mockRejectedValueOnce(Error('restricted-service-exited'));
    await expect(sample()).rejects.toThrow('restricted-service-exited');
    await expect(publishedBarrier(record,'services',[{...home,owner:{pid:33,birth:'early'}}],publication,basis)).rejects.toThrow();
    record.state.progress.ready=false;
    await expect(sample()).rejects.toThrow();
    expect(verify).toHaveBeenCalledTimes(2);
  }finally{verify.mockRestore();}
});

it('roster scheduling rechecks every authorized owner and the original restarters',async()=>{
  const {record,home,publication,basis}=barrier();
  const live={...home,owner:{pid:215,birth:'new'},build:'after'};
  const view=(home:Home)=>({census:{homes:[home]}} as roster.PublishedView);
  const verify=vi.spyOn(roster,'publishedRoster').mockResolvedValue(view(live));
  try{
    const sample=()=>publishedBarrier(record,'roster',[live],publication,basis);
    await expect(sample()).resolves.toEqual({inhibited:true,routerHandoff:true});
    expect(verify).toHaveBeenCalledWith(record,basis);
    verify.mockResolvedValueOnce(view(home));await expect(sample()).rejects.toThrow('apply-roster-drift');
    verify.mockRejectedValueOnce(Error('terminal-drift'));await expect(sample()).rejects.toThrow('terminal-drift');
    await expect(publishedBarrier(record,'closed',[live],publication,basis)).rejects.toThrow();
  }finally{verify.mockRestore();}
});
