import { piSessionId } from "./deploy-session-fixture";
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {expect,it,onTestFinished} from 'vitest';
import {grantLaunch,publishLaunchFile,readAdmission,readBoundLaunch,setAdmission,withDeploySpawn} from '../deploy-admission';
import {bindLegacyFile} from '../deploy-site-legacy-wrapper';
import {approvedWrapper,installGuardedWrapper,type WrapperGrant} from '../deploy-site-wrapper';
import {captureLegacyShim,installLegacyFence,legacyFenceOriginal,observeLegacyFence,saveLegacyFence} from '../deploy-legacy-shim';
import {legacyHooks,type LegacyPorts} from '../deploy-ledger-bootstrap';
import {canonicalJson,type Request,type Site} from '../deploy-wire';
import {completedBinding} from '../deploy-site-observe';

const hash=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
function fixture(){
  const root=mkdtempSync(join(realpathSync(process.env.SPIDER_GLOBAL_ROOT!), 'legacy-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
async function wrapperFixture(){
  const root=fixture(),run=randomUUID(),action='e'.repeat(64),stage=join(root,'stage'),shim=join(root,'extensions/shim.ts');
  const site:Site={root,runDir:join(root,'roam/deploy/runs'),agentDir:root,machine:randomUUID(),role:'box'};
  mkdirSync(join(site.runDir,run,action,'act'),{recursive:true,mode:0o700});
  mkdirSync(join(root,'extensions'),{mode:0o700});
  writeFileSync(join(root,'roam/config.json'),'{}',{mode:0o600});
  writeFileSync(shim,'original',{mode:0o600});
  const from={run,action,slot:'act'},journal=saveLegacyFence(site,from,captureLegacyShim(shim));
  await installLegacyFence(site,from,journal,async()=>{});
  await setAdmission(root,run,'closed');
  const admission=await readAdmission(root);if(admission.state!=='valid')throw Error('admission');
  const paths=['scripts/release/legacy-wrapper.mjs','dist/roam/legacy-binding.mjs'];
  const entries=paths.map(path=>{const bytes=Buffer.from(path);mkdirSync(join(stage,path,'..'),{recursive:true,mode:0o700});
    writeFileSync(join(stage,path),bytes,{mode:0o600});return {path,size:bytes.length,sha256:hash(bytes)};});
  const manifest=Buffer.from(JSON.stringify({entries})),expected=entries[0].sha256;
  const binding={root,run,generation:admission.generation,wrapper:expected,bundle:'/bundle',sha256:'a'.repeat(64),node:'b'.repeat(64),
    helper:join(stage,paths[1]),helperSha256:entries[1].sha256,sessions:[]};
  const grant:WrapperGrant={stage,manifest,manifestSha256:hash(manifest),binding,capability:{from,artifact:journal},journal:{from,artifact:journal},authorize:async()=>{}};
  return {site,shim,grant,expected,from,journal};
}

it('retries a wrapper binding interrupted before rename and adopts a completed wrapper',async()=>{
  const {site,shim,grant,expected}=await wrapperFixture();let calls=0;
  grant.authorize=async()=>{if(++calls===2)throw Error('interrupted');};
  await expect(installGuardedWrapper(site,grant,shim,expected)).rejects.toThrow('interrupted');
  expect(readFileSync(`${shim}.binding.json`).length).toBeGreaterThan(0);
  expect(readdirSync(join(site.root,'extensions')).filter(name=>name.startsWith('.guard-'))).toEqual([]);
  grant.authorize=async()=>{};
  const proof=await installGuardedWrapper(site,grant,shim,expected);
  expect(hash(readFileSync(shim))).toBe(expected);
  expect(await installGuardedWrapper(site,grant,shim,expected)).toEqual(proof);
});

it('replays the restore hook after publishing its wrapper receipt',async()=>{
  const {site,grant,expected,from,journal}=await wrapperFixture(),original=legacyFenceOriginal(site,from,journal);
  const cut={id:'ledger-v15',mode:'trial',attempt:from.run,release:'d'.repeat(64)} as LegacyPorts['cut'];
  const release={schema:15,archiveSha256:'a'.repeat(64),releaseSha256:cut.release,lockSha256:'b'.repeat(64),build:'build',pi:'1.0',readyAt:1};
  const {bytes:_,...shim}=original;
  const cap=Buffer.from(canonicalJson({version:1,run:from.run,machine:site.machine,cut:hash(Buffer.from(canonicalJson(cut))),release,inventory:null,
    shim,stage:{name:'stage.json',sha256:'c'.repeat(64),bytes:1},wrapper:expected,readiness:'e'.repeat(64)}));
  writeFileSync(join(site.runDir,from.run,from.action,'act','legacy-capability.json'),cap,{mode:0o600});
  grant.capability={from,artifact:{name:'legacy-capability.json',sha256:hash(cap),bytes:cap.length}};
  const ports={cut,wrapper:async()=>grant} as unknown as LegacyPorts;
  const action='f'.repeat(64);mkdirSync(join(site.runDir,from.run,action,'act'),{recursive:true,mode:0o700});
  const request={run:from.run,action,target:site.machine,role:'act',step:'resume'} as Request;
  const first=await legacyHooks(ports).restoreShim(site,request);
  expect(await legacyHooks(ports).restoreShim(site,request)).toEqual(first);
  const receipt=join(site.runDir,from.run,action,'act','guarded-wrapper.json');
  writeFileSync(receipt,'conflict');
  await expect(legacyHooks(ports).restoreShim(site,request)).rejects.toThrow();
  expect(readFileSync(receipt,'utf8')).toBe('conflict');
});

it('does not replace a conflicting wrapper binding',async()=>{
  const {site,shim,grant,expected,from,journal}=await wrapperFixture();
  writeFileSync(`${shim}.binding.json`,'conflict',{mode:0o600});
  await expect(installGuardedWrapper(site,grant,shim,expected)).rejects.toThrow();
  expect(readFileSync(`${shim}.binding.json`,'utf8')).toBe('conflict');
  expect(observeLegacyFence(site,from,journal)).toBe('after');
});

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
