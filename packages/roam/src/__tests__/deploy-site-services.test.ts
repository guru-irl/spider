import {expect,it,vi} from 'vitest';
import * as observations from '../deploy-site-observe';
import {siteSources} from '../deploy-site-managers';
import {launchBindings} from '../deploy-site-launch';
import type {RetainedSite} from '../deploy-site-record';
import type {Site} from '../deploy-wire';

const fixture=vi.hoisted(()=>({pid:null as null|number,mode:'normal',generation:2,path:'',verify:vi.fn(),inspect:vi.fn(),receipt:vi.fn()}));
vi.mock('@spider/herdr/sessions/id-lock',async original=>({...await original<typeof import('@spider/herdr/sessions/id-lock')>(),localBootId:async()=>'boot'}));
vi.mock('../deploy-admission',async original=>({...await original<typeof import('../deploy-admission')>(),hasServicePermit:async()=>false,readAdmission:async()=>({state:'valid',mode:fixture.mode,generation:fixture.generation,run:'run'})}));
vi.mock('../deploy-ledger-site-evidence',async original=>({...await original<typeof import('../deploy-ledger-site-evidence')>(),readMigrationRoster:()=>({pause:{action:'pause'},inputs:{external:{}}})}));
vi.mock('../deploy-manager-transition',()=>({managerTransition:()=>({verifyRestored:fixture.receipt})}));
vi.mock('../deploy-inhibit-managers',async original=>({...await original<typeof import('../deploy-inhibit-managers')>(),managers:()=>({targets:[{id:'unit'}],read:async()=>({id:'unit',sha:'definition',pid:fixture.pid})})}));
vi.mock('../maintenance-jobs',async original=>({...await original<typeof import('../maintenance-jobs')>(),createManagerJobs:()=>({observeJobs:async()=>[{label:'unit',definitionSha256:'definition',pid:fixture.pid,
  birth:fixture.pid?'now':null,active:fixture.pid!==null,path:fixture.path,node:'/node'}]})}));
vi.mock('../deploy-site-physical',async original=>({...await original<typeof import('../deploy-site-physical')>(),verifyServiceProcess:fixture.verify}));
vi.mock('../deploy-ledger-managers',async original=>({...await original<typeof import('../deploy-ledger-managers')>(),observeRestarters:fixture.inspect}));
vi.mock('../deploy-site-fence',async original=>({...await original<typeof import('../deploy-site-fence')>(),readSiteArtifact:()=>Buffer.from(JSON.stringify({inventory:{boot:'boot',core:{},entries:[]}}))}));
const site={machine:'box.invalid',root:'/box',role:'box'} as Site;
function sources(){
  const record={site,run:'run',approved:{generations:{[site.machine]:2}},managers:{route:{},uid:501,platform:'linux',units:[{id:'unit',active:true,unitFileState:'enabled'}]},current:async()=>{},
    snapshot:{jobs:[{label:'unit',definitionSha256:'definition',pid:1,birth:'old',active:true,path:'/bin',node:'/node'}]}} as unknown as RetainedSite;
  const source=siteSources(record,{sample:async()=>({boot:'boot',core:{},owner:null,triggers:[],coverage:{}}),setKeep:vi.fn(),setTrigger:vi.fn()} as never,{platform:'linux',uid:501} as never);
  return {record,source};
}
it('accepts the missing process PATH only while the pinned service is stopped',async()=>{
  const {source}=sources();fixture.pid=null;fixture.path='';
  expect((await source.observe(site,'run')).service.pid).toBeNull();
  fixture.pid=2;await expect(source.observe(site,'run')).rejects.toThrow('manager-drift');
});
it('rechecks a restored service after finish retired the permit for this generation',async()=>{
  const {source}=sources();fixture.pid=2;fixture.path='/bin';fixture.generation=2;fixture.mode='normal';
  expect((await source.observe(site,'run')).service.authorized).toBe(true);
  expect(fixture.verify).toHaveBeenCalled();
  expect(fixture.receipt).toHaveBeenCalledWith(2,'now');
  fixture.generation=3;await expect(source.observe(site,'run')).rejects.toThrow('manager-admission');
  fixture.generation=2;fixture.mode='services';await expect(source.observe(site,'run')).rejects.toThrow('manager-admission');
});
it('uses restoration authority for a restarted service at resume',async()=>{
  const {record,source}=sources();
  fixture.inspect.mockResolvedValue({inventory:{unknown:[],boot:'boot',core:{},entries:[]}});
  const {actor}=launchBindings(record,site,source,{} as never,{restart:{}} as never,{} as never);
  await actor.inspectExternal(site,{step:'resume'} as never,{} as never,{});
  expect(fixture.inspect).toHaveBeenCalledWith(site,'run',source.route,source.manager,undefined,'restore');
});

it('binds a box-only arm to the first changed site rather than the hub',()=>{
  const state={spec:{hub:'hub',machines:['hub','box']},targets:[{target:'box',history:[{intent:{step:'pause'}}]}],
    roots:[{intent:{step:'restore',target:'box',action:'box-parent'}}]};
  expect(observations.restoreParent(state as never)).toBe('box-parent');
});
