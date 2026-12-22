import {readFileSync} from 'node:fs';
import {getTerminalRecord} from '@spider/herdr/client/hc';
import {processStartIdentity} from '@spider/herdr/jobs/handoff';
import {localHerdrConnection,probeLocalProcess} from './relocate/local';
import {ledgerPlatform} from './deploy-ledger-descriptors';
import {parseWriterTable} from './deploy-ledger-writers';
import {callPinnedCore,type PinnedCoreRoute} from './deploy-inhibit';
import {launchEnvironmentKeys,type LaunchSource,type TerminalIdentity} from './deploy-terminal-record';
import type {Session,Site} from './deploy-wire';

export function terminalIdentity(s:Session):TerminalIdentity {
  const {owner,sessionId}=s.home;
  if(!owner || s.launcher!=='herdr-pane')throw Error('trial-launch-owner');
  return {...owner,address:s.terminal,session:sessionId,created_ms:s.createdAt,boot:s.boot,cwd:s.cwd,file:s.file};
}
function allowed(pid:number){
  if(process.platform==='darwin')return null;
  const bytes=readFileSync(`/proc/${pid}/environ`),env:Record<string,string>={};
  try{
    if(bytes.length>1048576 || bytes.at(-1)!==0)throw Error('trial-launch-environment');
    for(let start=0;start<bytes.length;){
      const end=bytes.indexOf(0,start),field=bytes.subarray(start,end),eq=field.indexOf(61);
      start=end+1;
      if(eq<1)continue;
      const key=field.toString('utf8',0,eq);
      if(!launchEnvironmentKeys.includes(key))continue;
      if(Object.hasOwn(env,key))throw Error('trial-launch-environment');
      env[key]=new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(field.subarray(eq+1));
    }
    return env;
  }finally{bytes.fill(0);}
}
export function terminalSource(site:Site,route:PinnedCoreRoute):LaunchSource {
  const {binary,env}=localHerdrConnection(site.root);
  return {
    get:address=>getTerminalRecord(binary,{...env,HC_SOCKET:route.socket},route.coreId,address),
    async holder(instance,parent){
      const status=await callPinnedCore(route.socket,route.coreId,'server.status',{}) as {core:{id:string};holders:{pid:number;instance:string;terminals:number}[]};
      const rows=status.holders.filter(h=>(instance===null ? h.pid===parent : h.instance===instance) && h.terminals>0);
      if(status.core.id!==route.coreId || rows.length!==1)throw Error('trial-launch-holder');
      const {pid}=rows[0],birth=processStartIdentity(pid);
      if(!birth)throw Error('trial-launch-holder');
      return {pid,birth,instance:rows[0].instance};
    },
    async process(pid){
      const row=parseWriterTable(await ledgerPlatform(process.platform).table()).get(pid);
      const live=await probeLocalProcess(pid);
      if(!row || row.uid!==process.getuid?.() || live.kind!=='live' || !live.pi)throw Error('trial-launch-owner');
      const env=allowed(pid);
      if(processStartIdentity(pid)!==live.startIdentity)throw Error('trial-launch-owner');
      return {pid,parent:row.parent,pi:live.pi,birth:live.startIdentity,env};
    },
  };
}
