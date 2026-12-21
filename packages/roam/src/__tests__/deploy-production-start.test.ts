import {physicalJoin} from '../deploy-production';
import {deployPhases,type Request} from '../deploy-wire';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,realpathSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {test,expect,vi,onTestFinished} from 'vitest';
import {main} from '../../../host/src/roam/cli-main';
import {installedJobSource,installedOwner} from '../deploy-hub-install';
import {deployFakes} from './deploy-fakes';

const run='00000000-0000-4000-8000-000000000009';
const output={out(){},err(){}};

test('real CLI startup installs both the worker and the owner and refuses an unverified local hub',async()=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'deploy-start-')));
  onTestFinished(()=>{vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true});});
  vi.stubEnv('SPIDER_GLOBAL_ROOT',root);
  const site={...deployFakes().site,root,runDir:join(root,'roam/deploy/runs')};
  const directory=join(site.runDir,run,'site');
  mkdirSync(directory,{recursive:true,mode:0o700});
  writeFileSync(join(directory,'log.json'),'{"digest":"unverified"}',{mode:0o600});
  await main(['roam','deploy-job','--invalid'],output);
  expect(()=>installedJobSource(site,run)).toThrow('trial-head-invalid');
  expect(await main(['roam','deploy','--invalid'],output)).toBe(2);
  const ports=installedOwner(root);
  expect(ports.trial?.pipeline).toBeTypeOf('function');
  await expect(ports.prepareOwner!('migration')).rejects.toThrow('trial-hub-identity-unverified');
  await expect(ports.prepareOwner!('trial')).rejects.toThrow('trial-hub-identity-unverified');
  const peers=Array.from({length:7},(_,i)=>({machineId:`00000000-0000-4000-8000-00000000000${i+1}`,
    alias:`peer-${i}`,node:'/node',pi:'/pi',cli:'/cli',core:'/core',globalRoot:'/root'}));
  const config={machineId:run,hubMachineId:run,enabled:true,role:'hub',coreUnit:'test.service',peers};
  writeFileSync(join(root,'roam/config.json'),JSON.stringify(config),{mode:0o600});
  writeFileSync(join(root,'roam/machine.json'),JSON.stringify({machineId:run}),{mode:0o600});
  await expect(ports.prepareOwner!('trial')).resolves.toBeUndefined();
  expect(ports.trial?.apply).toBe(true);
  await expect(ports.prepareOwner!('migration')).resolves.toBeUndefined();
});

test('production registers each physical phase without opening a launch, service or database at registration',async()=>{
  const join=physicalJoin(()=>{throw Error('unexpected inventory');});
  const site={...deployFakes().site,role:'hub' as const};
  const spec={run,hub:site.machine,cut:{mode:'apply'},workers:{[site.machine]:'a'.repeat(64)}};
  const owner={approval:{attempt:run},sites:new Map([[site.machine,{ctx:{site,stage:{workerSha256:spec.workers[site.machine]}}}]])};
  const state={spec,targets:[],roots:[],events:[],progress:{}};
  const trial={spec,record:{read:async()=>state}};
  const plugin=await join.plugin(...[owner,trial] as unknown as Parameters<typeof join.plugin>);
  expect([...plugin.phases.keys()]).toEqual(deployPhases);
  const local=join.site(site,run);
  expect(local.apply).toBeTypeOf('function');
  const record={site,run,state,approved:spec,current:async()=>{throw Error('untrusted head');}};
  const phases=local.apply!(...[record,site,async()=>{throw Error('unexpected cold observation');},{}] as unknown as Parameters<NonNullable<typeof local.apply>>);
  for(const phase of deployPhases.slice(4)){
    const provider=phases.get(phase)!;
    expect(provider?.act).toBeTypeOf('function');expect(provider?.observe).toBeTypeOf('function');
    const q={step:phase,verb:phase,role:'act',run,target:'foreign'} as Request;
    await expect(Promise.resolve().then(()=>provider.act(site,q))).rejects.toThrow();
  }
});
