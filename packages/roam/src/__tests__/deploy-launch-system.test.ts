import { piSessionId } from "./deploy-session-fixture";
import {syncBuiltinESMExports} from 'node:module';
import childProcess,{spawnSync} from 'node:child_process';
import {dirname,delimiter,join,resolve} from 'node:path';
import {existsSync,realpathSync,mkdirSync,mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir,userInfo} from 'node:os';
import {it,expect,onTestFinished,vi} from 'vitest';
import {openSqliteRaw} from '@spider/db-core';
import {deployFakes} from './deploy-fakes';
import {physicalLaunch} from '../deploy-launch-system';
import {sha} from '../deploy-site-physical';
import type {Session} from '../deploy-wire';

function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'deploy-restart-'))),agentDir=join(root,'agent');
  mkdirSync(agentDir,{mode:0o700});
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(agentDir,'session.jsonl'),site={...deployFakes().site,agentDir,root};
  const sessionId=piSessionId(1);
  const session:Session={home:{sessionId,machine:site.machine,epoch:null,owner:{pid:9999,birth:'before'},role:'ordinary',build:null},
    kind:'resident',launcher:'herdr-pane',uid:process.getuid!(),createdAt:1,boot:'boot',core:'core',terminal:'t1',cwd:root,file,
    provider:'local-test',model:'fixture-model',thinking:'off'};
  writeFileSync(file,JSON.stringify({type:'session',id:sessionId,cwd:root})+'\n',{mode:0o600});
  const launch=physicalLaunch(()=>{throw Error('no launcher during inspection');});
  return {site,session,launch};
}

it('checks the transcript identity and current home without opening a writable runtime',async()=>{
  const {site,session,launch}=fixture(),{restart}=launch,file=join(site.root,'spider.db');
  const db=openSqliteRaw(file);
  try{db.exec('CREATE TABLE session_homes(session_id TEXT PRIMARY KEY,machine_id TEXT,epoch INTEGER,state TEXT,destination TEXT)');}finally{db.close();}
  const prior=sha(readFileSync(file));
  expect(await restart.verifyHome(site,session)).toBe(true);
  expect(await restart.verifyHome(site,{...session,cwd:site.agentDir})).toBe(false);
  expect(sha(readFileSync(file))).toBe(prior);
  const writer=openSqliteRaw(file);
  try{writer.prepare('INSERT INTO session_homes VALUES (?,?,?,?,?)').run(session.home.sessionId,site.machine,3,'running',null);}finally{writer.close();}
  expect(await restart.verifyHome(site,session)).toBe(false);
  const managed={...session,kind:'managed' as const,home:{...session.home,epoch:3}};
  expect(await restart.verifyHome(site,managed)).toBe(true);
  expect(await restart.verifyHome(site,{...managed,home:{...managed.home,epoch:2}})).toBe(false);
});

it('requires positive evidence of exit and refuses an unrelated live actor',async()=>{
  const {launch}=fixture();
  const child=spawnSync(process.execPath,['-e','process.exit(0)'],{timeout:5000});
  expect(child.status).toBe(0);
  expect(await launch.exited(child.pid,'retained')).toBe(true);
  expect(await launch.exited(process.pid,'unrelated')).toBe(false);
  expect(await launch.exited(0,'bogus')).toBe(false);
});

it('asks the pinned offline Pi runtime for the selected model only',async()=>{
  const {site,launch,session}=fixture(),path=realpathSync(resolve('node_modules/.bin/pi'));
  const pi={path,sha256:sha(readFileSync(path))};
  const provider={baseUrl:'http://localhost.invalid',api:'openai-completions',apiKey:'fixture',models:[{id:session.model,name:'Fixture'}]};
  writeFileSync(join(site.agentDir,'models.json'),JSON.stringify({providers:{[session.provider]:provider}}),{mode:0o600});
  expect(await launch.restart.modelAvailable(site,session,pi)).toBe(true);
  expect(await launch.restart.modelAvailable(site,{...session,model:'missing'},pi)).toBe(false);
  expect(await launch.restart.modelAvailable(site,session,{...pi,sha256:'0'.repeat(64)})).toBe(false);
  expect(existsSync(join(site.agentDir,'auth.json'))).toBe(false);
},30000);

it('uses the fixed deploy environment for offline model inspection',async()=>{
  const {site,launch,session}=fixture(),path=realpathSync(resolve('node_modules/.bin/pi'));
  const child=vi.spyOn(childProcess,'spawnSync');syncBuiltinESMExports();
  vi.stubEnv('HOME',site.root);vi.stubEnv('PATH',site.root);
  try{
    await launch.restart.modelAvailable(site,session,{path,sha256:sha(readFileSync(path))});
    const options=child.mock.calls[0][2]!;
    expect(options.env).toMatchObject({HOME:userInfo().homedir,PI_OFFLINE:'1',PI_CODING_AGENT_DIR:site.agentDir});
    expect(options.env?.PATH?.split(delimiter)).toEqual([...new Set([dirname(process.execPath),'/usr/bin','/bin',...(process.platform==='darwin'?['/usr/sbin','/sbin']:[])])]);
  }finally{vi.unstubAllEnvs();child.mockRestore();syncBuiltinESMExports();}
},30000);
