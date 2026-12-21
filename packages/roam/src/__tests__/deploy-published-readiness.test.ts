import {expect,it,vi} from 'vitest';
import {deployFakes} from './deploy-fakes';
import {readinessForHead} from '../deploy-site-handlers';
import {publishedReadiness} from '../deploy-published-readiness';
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
