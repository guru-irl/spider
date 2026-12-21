import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {expect,it,onTestFinished} from 'vitest';
import {deployFakes} from './deploy-fakes';
import {assertLegacyLoaderEvidence} from '../deploy-ledger-bootstrap';
import {resolveSiteLoaders} from '../deploy-site-loaders';
import {captureLegacyShim} from '../deploy-legacy-shim';
import {sha} from '../deploy-site-physical';

const pi=realpathSync(resolve('node_modules/.bin/pi'));
function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'deploy-loaders-')));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const site={...deployFakes().site,root,agentDir:join(root,'agent'),runDir:join(root,'runs')};
  const cwd=join(root,'project'),loader=join(site.agentDir,'extensions/spider.ts');
  for(const path of [join(site.agentDir,'extensions'),join(cwd,'.pi/extensions')])mkdirSync(path,{mode:0o700,recursive:true});
  writeFileSync(loader,'throw Error("never evaluate extension code");\n',{mode:0o600});
  const shim=captureLegacyShim(loader),settings=join(site.agentDir,'settings.json');
  writeFileSync(settings,'{}',{mode:0o600});
  const mapping={agentDirectory:site.agentDir,cwd,extensionArguments:[] as string[]};
  const input={site,shim,pi,settingsSha256:sha('{}'),projects:[cwd],recovery:[mapping]};
  return {input,settings,cwd,loader,mapping};
}

it('finds the same implicit extension in Pi and recovery without executing it',()=>{
  const {input,loader}=fixture();
  const result=resolveSiteLoaders(input);
  expect(assertLegacyLoaderEvidence(result).path).toBe(loader);
  expect(result.routes.find(r=>r.kind==='recovery')?.paths).toEqual([loader]);
  expect(result.routes.find(r=>r.kind==='implicit')?.paths).toEqual([loader]);
},30000);

it.each(['global','project','package','recovery','drift'] as const)('holds a second or changed loader: %s',kind=>{
  const {input,settings,cwd,loader,mapping}=fixture();
  const alias=join(cwd,'another.ts');symlinkSync(loader,alias);
  if(kind==='global'){
    const text=JSON.stringify({extensions:[alias]});writeFileSync(settings,text);input.settingsSha256=sha(text);
  }else if(kind==='project')symlinkSync(loader,join(cwd,'.pi/extensions/other.ts'));
  else if(kind==='package'){
    const dir=join(cwd,'plugin');mkdirSync(dir,{mode:0o700});
    writeFileSync(join(dir,'package.json'),JSON.stringify({name:'different',pi:{extensions:['./index.ts']}}));
    symlinkSync(loader,join(dir,'index.ts'));
    writeFileSync(join(cwd,'.pi/settings.json'),JSON.stringify({packages:[dir]}),{mode:0o600});
  }else if(kind==='recovery')mapping.extensionArguments.push('-e',alias);
  else writeFileSync(loader,'changed');
  expect(()=>resolveSiteLoaders(input)).toThrow('legacy-loader-unverified');
},30000);
