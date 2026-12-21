import { piSessionId } from "./deploy-session-fixture";
import {once} from 'node:events';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {expect,it,onTestFinished} from 'vitest';
import {createMessageReader,writeMessage} from '../../../intercom/src/broker/framing';
import {legacyBoxTree} from '../deploy-mac';
import {canonicalJson} from '../deploy-wire';
import {sha} from '../deploy-site-physical';
import {recoverDescendants} from '../deploy-writer-enrollment';
import {deployFakes} from './deploy-fakes';

async function fixture(){
  const agentDir=realpathSync(mkdtempSync(join(tmpdir(),'b-'))),site={...deployFakes().site,role:'box' as const,root:agentDir,agentDir};
  const pkg=join(agentDir,'spider-releases','a'.repeat(64),'node_modules/@guru-irl/spider'),script=join(pkg,'dist/intercom/broker.mjs');
  const socket=join(agentDir,'intercom/broker.sock'),marker=join(agentDir,'intercom/broker-build.json');
  for(const path of [script,socket])mkdirSync(dirname(path),{recursive:true,mode:0o700});
  writeFileSync(script,'original broker',{mode:0o600});
  const tree=sha(canonicalJson(legacyBoxTree(pkg)));
  const pid=721,birth='posix:Mon Dec 21 00:00:02 2020',boot='local-boot',uid=process.getuid!(),node='/bin/node';
  const owner={pid,birth,boot,uid},after=Date.UTC(2020,11,21);
  const options={version:1,features:['intercom-exchange-v1'],silent:false,duplicate:false,script,birth,after};
  const requests:unknown[]=[];
  const server=createServer(stream=>{
    stream.on('data',createMessageReader(raw=>{
      requests.push(raw);
      if(!options.silent)writeMessage(stream,{type:'health_ok',requestId:(raw as {requestId:string}).requestId,
        protocol:'pi-intercom',version:options.version,features:options.features});
    },()=>stream.destroy()));
  });
  onTestFinished(async()=>{if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(agentDir,{recursive:true,force:true});});
  server.listen(socket);await once(server,'listening');chmodSync(socket,0o600);
  const executable=sha('node'),host={session:piSessionId(),pid:40,birth:'pi-birth'};
  const pins=[{role:'broker' as const,pid:50,birth:'old',boot,uid,path:node,executable,argvSha256:sha(canonicalJson([node,script]))}];
  const os={async argv(){return [node,options.script];},async table(){return `40 1 40 ${uid} pi\n${pid} 1 ${pid} ${uid} ${node} ${options.script}`;},
    async probe(id:number){return id===50?null:{...owner,birth:id===40?host.birth:options.birth,path:node,executable};},
    async sockets(){return (options.duplicate?[pid,pid+1]:[pid]).map(pid=>({pid,path:socket,clients:[]}));}};
  const check=()=>recoverDescendants(site,pins,[host],{legacyBroker:{packageDir:pkg,treeSha256:tree,after:options.after}},os);
  return {site,script,marker,options,requests,check,owner};
}

it('accepts the sole restored v14 broker using only the helper health exchange',async()=>{
  const f=await fixture();
  expect(await f.check()).toMatchObject([{pid:f.owner.pid,birth:f.owner.birth}]);
  expect(f.requests).toEqual([{type:'health',requestId:expect.any(String)}]);
  expect(existsSync(f.marker)).toBe(false);
});

it.each(['outside-tree','hash','duplicate','birth','protocol','capability','silent'] as const)('holds a restored v14 broker by name: %s',async fault=>{
  const f=await fixture();
  if(fault==='outside-tree'){
    f.options.script=join(f.site.agentDir,'intercom/broker.mjs');writeFileSync(f.options.script,'original broker');
  }
  if(fault==='hash')writeFileSync(f.script,'another broker');
  if(fault==='duplicate')f.options.duplicate=true;
  if(fault==='birth')f.options.after+=2000;
  if(fault==='protocol')f.options.version++;
  if(fault==='capability')f.options.features=[];
  if(fault==='silent')f.options.silent=true;
  await expect(f.check()).rejects.toThrow(`v14-broker-${fault==='capability'?'protocol':fault}`);
  expect(existsSync(f.marker)).toBe(false);
});
