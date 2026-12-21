import { piSessionId } from "./deploy-session-fixture";
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {expect,it,onTestFinished} from 'vitest';
import {grantLaunch,publishLaunchFile,readBoundLaunch,setAdmission,withDeploySpawn} from '../deploy-admission';
import {bindLegacyFile} from '../deploy-site-legacy-wrapper';
import {approvedWrapper} from '../deploy-site-wrapper';
import {completedBinding} from '../deploy-site-observe';

const hash=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
function fixture(){
  const root=mkdtempSync(join(realpathSync(process.env.SPIDER_GLOBAL_ROOT!), 'legacy-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
it('requires the exact release-approved wrapper bytes',()=>{
  const root=fixture(), path='scripts/release/legacy-wrapper.mjs', bytes=Buffer.from('approved');
  mkdirSync(join(root,'scripts/release'),{recursive:true,mode:0o700});
  writeFileSync(join(root,path),bytes,{mode:0o600});
  const manifest=Buffer.from(JSON.stringify({entries:[{path,size:bytes.length,sha256:hash(bytes)}]}));
  expect(approvedWrapper(root,manifest,hash(manifest)).bytes).toEqual(bytes);
  expect(()=>approvedWrapper(root,manifest,'a'.repeat(64))).toThrow('legacy-manifest-mismatch');
  writeFileSync(join(root,path),'modified');
  expect(()=>approvedWrapper(root,manifest,hash(manifest))).toThrow('legacy-wrapper-mismatch');
});
it('loads the prior extension only through the pinned built helper and a one-use file',async()=>{
  const root=fixture(),run=randomUUID(),action='d'.repeat(64),session=piSessionId(),key=randomBytes(32);
  mkdirSync(join(root,'roam/deploy/runs',run,action,'act'),{recursive:true,mode:0o700});
  writeFileSync(join(root,'roam/config.json'),'{}',{mode:0o600});
  await setAdmission(root,run,'roster');
  await grantLaunch(root,{run,session,action,generation:0},hash(key));
  const file=await withDeploySpawn(root,session,0,async claim=>publishLaunchFile(root,claim!),key);
  const helper=resolve('dist/roam/legacy-binding.mjs'),shim=join(root,'guard.mjs'),bundle=join(root,'old.mjs'),transcript=join(root,'session.jsonl');
  writeFileSync(shim,readFileSync('scripts/release/legacy-wrapper.mjs'),{mode:0o600});
  writeFileSync(transcript,'{}',{mode:0o600});
  writeFileSync(bundle,`export default () => console.log(process.env.SPIDER_DEPLOY_LAUNCH_FILE?'leaked':'loaded')`,{mode:0o600});
  writeFileSync(join(root,'child.mjs'),`import guarded from './guard.mjs';await guarded({});`,{mode:0o600});
  const bind=(helperSha256:string)=>writeFileSync(`${shim}.binding.json`,JSON.stringify({root,run,generation:0,wrapper:hash(readFileSync(shim)),
    node:hash(readFileSync(process.execPath)),helper,helperSha256,bundle,sha256:hash(readFileSync(bundle)),sessions:[{id:session,file:transcript,cwd:root}]}),{mode:0o600});
  const launch=()=>spawnSync(process.execPath,['child.mjs','--session',transcript],{cwd:root,encoding:'utf8',timeout:3000,
    env:{SPIDER_DEPLOY_LAUNCH_FILE:file,SPIDER_GLOBAL_ROOT:root,HOME:root,PATH:process.env.PATH}});
  bind('0'.repeat(64));expect(launch().stderr).toContain('legacy-launch-denied');expect(readBoundLaunch(root,action)).toBeNull();
  bind(hash(readFileSync(helper)));const child=launch();expect(child.stderr).toBe('');expect(child.stdout.trim()).toBe('loaded');
  expect(readBoundLaunch(root,action)).toMatchObject({session,pid:child.pid});
  expect(launch()).toMatchObject({status:1,stdout:''});
  await expect(completedBinding(root,run,0,session,action)).rejects.toThrow('trial-binding-admission');
  await setAdmission(root,run,'normal');
  expect(readBoundLaunch(root,action)).toBeNull();
  expect(await completedBinding(root,run,0,session,action)).toMatchObject({pid:child.pid,permit:{action}});
  await expect(completedBinding(root,run,0,piSessionId(),action)).rejects.toThrow('trial-binding-mismatch');
});
it('binds the exact child before loading and refuses a recreated launch file',async()=>{
  const root=fixture(),run=randomUUID(),action='a'.repeat(64),session=piSessionId(),secret=randomBytes(32);
  mkdirSync(join(root,'roam/deploy/runs',run,action,'act'),{recursive:true,mode:0o700});
  writeFileSync(join(root,'roam/config.json'),'{}',{mode:0o600});
  await setAdmission(root,run,'roster');
  await grantLaunch(root,{run,session,action,generation:0},hash(secret));
  const file=await withDeploySpawn(root,session,0,async claim=>publishLaunchFile(root,claim!),secret);
  const bytes=readFileSync(file);
  await bindLegacyFile(root,session,file,run,0);
  expect(readBoundLaunch(root,action)).toMatchObject({session,pid:process.pid});
  await expect(bindLegacyFile(root,session,file,run,0)).rejects.toThrow();
  writeFileSync(file,bytes,{mode:0o600,flag:'wx'});
  await expect(bindLegacyFile(root,session,file,run,0)).rejects.toThrow('legacy-launch-denied');
});
