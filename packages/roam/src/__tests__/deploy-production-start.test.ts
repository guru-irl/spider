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
  await expect(ports.prepareOwner!('trial')).rejects.toThrow('trial-hub-identity-unverified');
  const peers=Array.from({length:7},(_,i)=>({machineId:`00000000-0000-4000-8000-00000000000${i+1}`,
    alias:`peer-${i}`,node:'/node',pi:'/pi',cli:'/cli',core:'/core',globalRoot:'/root'}));
  const config={machineId:run,hubMachineId:run,enabled:true,role:'hub',coreUnit:'test.service',peers};
  writeFileSync(join(root,'roam/config.json'),JSON.stringify(config),{mode:0o600});
  writeFileSync(join(root,'roam/machine.json'),JSON.stringify({machineId:run}),{mode:0o600});
  await expect(ports.prepareOwner!('trial')).resolves.toBeUndefined();
  await expect(ports.prepareOwner!('migration')).rejects.toThrow('apply-bindings-missing');
});
