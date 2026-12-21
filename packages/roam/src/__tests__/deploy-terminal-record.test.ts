import { piSessionId } from "./deploy-session-fixture";
import {processStartTime} from '../../../subagents/src/process-identity';
import {createServer} from 'node:net';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {chmodSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {expect,it,onTestFinished} from 'vitest';
import {deployFakes} from './deploy-fakes';
import {deployCoreRun} from '../deploy-supervisor';
import {canonicalJson} from '../deploy-wire';
import {readTerminalLaunch,saveTerminalLaunch,loadTerminalLaunch,terminalReplay,spentReceipt,completedTrialLaunch,type LaunchSource} from '../deploy-terminal-record';
import type {SessionId} from '@spider/herdr';
import type {TrialEvidence} from '../deploy-cut-approval';

const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
function fixture(){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'d18-')));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const run='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',session=piSessionId() as SessionId;
  const site={...deployFakes().site,root,agentDir:join(root,'agent'),runDir:join(root,'roam/deploy/runs')};
  const action='a'.repeat(64),dir=join(site.runDir,run,action,'act');mkdirSync(dir,{recursive:true,mode:0o700});
  const pi=join(root,'pi'),file=join(root,'test session.jsonl'),cwd=join(root,'test work');
  writeFileSync(pi,'verified pi',{mode:0o700});
  const record={argv:['/usr/bin/env',`PI_CODING_AGENT_DIR=${site.agentDir}`,`SPIDER_GLOBAL_ROOT=${root}`,'PI_SUBAGENT_CHILD=0',pi,'--session',file,'--tools','read,write'],
    cwd,labels:{'herdr.space':'A','herdr.tab':'test β','example':'x = y'},restart_env:{TEAMS_ROUTER:'1',SPIDER_ROAM_PI:pi,PI_INTERCOM_STABLE_ID:'test-router',EXTRA:'α = b  '}};
  const original={...record,state:'live',pid:42,address:'t1',created_ms:120,holder:'worker',keep:false};
  const owner={session,file,cwd,boot:'boot',pid:42,birth:'birth-42',address:'t1',created_ms:120};
  const route={socket:join(root,'s'),coreId:'test-core'};
  const source:LaunchSource={get:async()=>original,holder:async()=>({instance:'worker',pid:4,birth:'birth-4'}),
    process:async pid=>({pid,birth:`birth-${pid}`,parent:4,pi:true,env:{...record.restart_env,PI_CODING_AGENT_DIR:site.agentDir,SPIDER_GLOBAL_ROOT:root,PI_SUBAGENT_CHILD:'0'}})};
  const paths={SPIDER_DEPLOY_LAUNCH_FILE:join(dir,`launch-${'1'.repeat(32)}.token`),SPIDER_HERDR_HANDOFF_FILE:join(dir,'handoff.json')};
  const request={sessionId:session,sessionFile:file,cwd,environment:{agentDirectory:site.agentDir,extensionArguments:[]},argv:['not','original'],env:{EXTRA:'wrong',UNRELATED:'never forwarded'},
    terminal:{background:true,noNotify:true,outliveParent:true,parent:null,labels:{wrong:'wrong'}}} as const;
  return {site,route,run,action,dir,owner,source,original,record,paths,request,pi};
}

it.each([true,false])('replays a v7 owner and its pre-inhibition keep=%s and router definition through terminal.run',async keep=>{
  const f=fixture(),{site,route,run,owner,source,record,request,paths}=f;
  const epoch={pid:process.pid,birth:processStartTime(process.pid)!,startedAt:12345};
  const baseline={epoch,address:owner.address,createdAt:owner.created_ms,pid:owner.pid,birth:owner.birth,keep};
  const capture=await readTerminalLaunch(site,route,owner,source,undefined,baseline);
  expect(capture.record.keep).toBe(keep);
  saveTerminalLaunch(site,run,capture,capture.sha256);
  const saved=loadTerminalLaunch(site,run,capture.sha256,owner.session,f.pi);
  for(const file of Object.values(paths))writeFileSync(file,'private',{mode:0o600});
  const calls:unknown[]=[];let restarted=true;
  const server=createServer(conn=>{
    let pending='';conn.on('data',chunk=>{
      pending+=chunk.toString();
      while(pending.includes('\n')){
        const at=pending.indexOf('\n'),q=JSON.parse(pending.slice(0,at));pending=pending.slice(at+1);calls.push(q);
        const result=q.method==='hello'?{generation:1,framed:false,core:{id:route.coreId},methods:['terminal.run','server.status']}:
          q.method==='server.status'?{core:{id:route.coreId},pid:restarted?process.pid+1:process.pid}:{address:'t2'};
        conn.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\n');
      }
    });
  });
  onTestFinished(async()=>{await new Promise<void>(done=>server.close(()=>done()));});
  server.listen(route.socket);await once(server,'listening');chmodSync(route.socket,0o600);
  await expect(deployCoreRun(route,terminalReplay(request,saved,paths))).rejects.toThrow('herdr-core-restarted');
  expect(calls).toHaveLength(2);expect(calls[1]).toMatchObject({method:'server.status'});
  restarted=false;calls.length=0;
  expect(await deployCoreRun(route,terminalReplay(request,saved,paths))).toEqual({terminal:'t2'});
  expect(calls).toHaveLength(3);
  expect(calls[2]).toEqual({jsonrpc:'2.0',id:3,method:'terminal.run',params:{argv:record.argv,cwd:record.cwd,labels:record.labels,
    env:{...record.restart_env,...paths},no_parent:true,no_notify:true,outlive_parent:true,keep}});
  expect(JSON.stringify(calls)).not.toContain('private');
});

it('accepts the authenticated trial successor for apply and rejects stale or forged spent paths',async()=>{
  const f=fixture(),{site,route,run,action,owner,source,original,record,paths}=f;
  const before=await readTerminalLaunch(site,route,owner,source);
  saveTerminalLaunch(site,run,before,before.sha256);
  const live={...original,pid:43,address:'t2',created_ms:300,restart_env:{...record.restart_env,...paths}};
  const next={...owner,pid:43,address:'t2',created_ms:300,birth:'birth-43'};
  const replay=spentReceipt(site,run,action,before,live);
  expect(JSON.stringify(replay)).not.toContain('test-router');
  const launch={run,action,session:owner.session,terminal:{prior:'t1',new:'t2'},bound:{pid:43,birth:next.birth,boot:next.boot},replay};
  function persist(name:string,value:unknown){
    const bytes=Buffer.from(canonicalJson(value)),file=join(f.dir,name);writeFileSync(file,bytes,{mode:0o600});
    return {artifact:{name,bytes:bytes.length,sha256:hash(bytes)},from:{run,action,slot:'act'}};
  }
  const bound={...launch.bound,run,replay,session:owner.session,launch:persist('launch-0.json',launch)};
  const cut={attempt:run,mode:'trial'},from={run,action,slot:'act'};
  const receipt=persist('trial.json',{version:1,cut,from,plan:{},restored:[{prior:{machine:site.machine},bindings:[bound]}]});
  const trial={cut,receipt} as unknown as TrialEvidence;
  const prior=completedTrialLaunch(site,trial,owner.session);
  const capture=(change:object={},evidence:typeof prior|undefined=prior)=>readTerminalLaunch(site,route,next,{...source,get:async()=>({...live,...change})},evidence);
  const after=await capture();expect(after.record).toEqual({...record,keep:false});
  expect(()=>completedTrialLaunch(site,{...trial,receipt:{...receipt,artifact:{...receipt.artifact,sha256:'b'.repeat(64)}}},owner.session)).toThrow('trial-launch-unauthenticated');
  const newPaths={SPIDER_DEPLOY_LAUNCH_FILE:paths.SPIDER_DEPLOY_LAUNCH_FILE.replace(run,owner.session),SPIDER_HERDR_HANDOFF_FILE:paths.SPIDER_HERDR_HANDOFF_FILE.replace(run,owner.session)};
  expect(terminalReplay(f.request,after,newPaths).env).toEqual({...record.restart_env,...newPaths});
  await expect(readTerminalLaunch(site,route,next,{...source,get:async()=>live})).rejects.toThrow('trial-launch-reserved');
  for(const change of [{keep:true},{created_ms:301},{address:'t3'},{labels:{...live.labels,'herdr.tab':'stale'}},
    {argv:[...live.argv,'--more']},{restart_env:{...live.restart_env,EXTRA:'changed'}},
    {restart_env:{...live.restart_env,SPIDER_DEPLOY_LAUNCH_FILE:join(f.dir,'forged')}},
    {restart_env:{...live.restart_env,SPIDER_HERDR_HANDOFF_FILE:join(f.dir,'forged')}}])await expect(capture(change)).rejects.toThrow('trial-launch');
  for(const file of Object.values(paths)){
    writeFileSync(file,'not spent',{mode:0o600});await expect(capture()).rejects.toThrow('trial-launch');unlinkSync(file);
  }
  writeFileSync(join(f.dir,'launch-0.json'),'{}');expect(()=>completedTrialLaunch(site,trial,owner.session)).toThrow('trial-launch');
});

it('holds missing, shell, wrong owner, wrong holder, unaccounted env and reserved launch fields without logging values',async()=>{
  const {site,route,owner,source,original}=fixture();
  const capture=(change:Partial<LaunchSource>)=>readTerminalLaunch(site,route,owner,{...source,...change});
  for(const fields of [null,{...original,line:'pi'},{...original,argv:['/bin/sh','-c','pi']},{...original,pid:44},{...original,holder:'wrong'}])
    await expect(capture({get:async()=>fields})).rejects.toThrow('trial-launch');
  const live=await source.process(owner.pid);
  for(const change of [{parent:12},{birth:'other'},{pi:false},{env:{...live.env,PI_INTERCOM_STABLE_ID:'other'}}])
    await expect(capture({process:async()=>({...live,...change})})).rejects.toThrow('trial-launch');
  for(const key of ['SPIDER_DEPLOY_LAUNCH_FILE','SPIDER_HERDR_HANDOFF_FILE']){
    for(const fields of [{restart_env:{...original.restart_env,[key]:'private'}},{argv:[...original.argv,`${key}=private`]}])
      await expect(capture({get:async()=>({...original,...fields})})).rejects.toThrow(/^trial-launch-reserved$/);
  }
});

it('refuses a reused terminal address, missing keep or a still armed terminal at stop',async()=>{
  const {site,route,owner,source,original}=fixture();
  const epoch={pid:process.pid,birth:processStartTime(process.pid)!,startedAt:12345};
  const baseline={epoch,address:owner.address,createdAt:owner.created_ms,pid:owner.pid,birth:owner.birth,keep:true};
  for(const change of [{createdAt:121},{pid:43},{address:'t2'},{birth:'other'}])
    await expect(readTerminalLaunch(site,route,owner,source,undefined,{...baseline,...change})).rejects.toThrow('terminal-drift');
  for(const keep of [true,undefined])
    await expect(readTerminalLaunch(site,route,owner,{...source,get:async()=>({...original,keep})},undefined,baseline)).rejects.toThrow('trial-launch');
});
