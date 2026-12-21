import {fixedDeployEnv} from './deploy-owner';
import {execFileSync,spawnSync} from 'node:child_process';
import {join} from 'node:path';
import {realpathSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {observeCoreIdentity} from '@spider/herdr/client/hc';
import {inspectIdLock,localBootId} from '@spider/herdr/sessions/id-lock';
import {inventorySnapshot,type ProcessInventoryPorts} from '@spider/herdr/sessions/lease';
import {readSessionHeader} from '@spider/herdr/sessions/launcher';
import {processStartTime} from '../../subagents/src/process-identity';
import {createProductionLocalExactHc} from './launcher';
import {readLocalRoamIdentity} from './local-identity';
import {localHerdrConnection} from './relocate/local';
import {observedHome} from './deploy-processes';
import {piPackage} from './deploy-preflight';
import {installedBytes,requireSite,sha} from './deploy-site-physical';
import {terminalSource} from './deploy-terminal-source';
import {artifactPath,strictFleetJson,type Site} from './deploy-wire';
import {privateBytes} from './fleet-observe';
import type {LaunchIO} from './deploy-site-launch';
import type {RestartInputs} from './deploy-supervisor';

export type LaunchInventory=(root:string,readOnly:boolean)=>ProcessInventoryPorts;
type Route=RestartInputs['core'];
async function connection(site:Site,route:Route){
  const local=localHerdrConnection(site.root);
  const env={...local.env,SPIDER_GLOBAL_ROOT:site.root,PI_CODING_AGENT_DIR:site.agentDir,HC_SOCKET:route.socket};
  const core=await observeCoreIdentity(local.binary,env,{timeoutMs:5000});
  requireSite(core.coreId===route.coreId && core.socket===route.socket && core.sessionNamespace,'core-drift');
  return {binary:local.binary,env:{...env,HC_SESSION:core.sessionNamespace},core:{...route,session:core.sessionNamespace}};
}

// Do not run Pi, load extensions, request a key or refresh a network catalogue.
const availability=`import {pathToFileURL} from 'node:url';
const [runtime,storage,provider,model]=process.argv.slice(1);
const {ModelRuntime}=await import(pathToFileURL(runtime).href);
const {ReadOnlyAuthStorage}=await import(pathToFileURL(storage).href);
const registry=await ModelRuntime.create({credentials:new ReadOnlyAuthStorage(),allowModelNetwork:false,refreshOnCreate:false});
const matches=(await registry.getAvailable(provider)).filter(m=>m.provider===provider && m.id===model);
process.exitCode=matches.length===1?0:1;`;

export function physicalLaunch(inventory:LaunchInventory):LaunchIO {
  return {
    async exited(pid,birth){
      if(!Number.isSafeInteger(pid) || pid<=0 || !birth)return false;
      try{process.kill(pid,0);return false;}catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH';}
    },
    restart:{
      async verifyCore(site,q,route){
        if(q.target!==site.machine || q.verb!=='restart')return false;
        await connection(site,route);return true;
      },
      async verifyHome(site,row){
        if(realpathSync(row.file)!==row.file || row.home.machine!==site.machine)return false;
        const header=await readSessionHeader(row.file);
        if(header.id!==row.home.sessionId || header.cwd!==row.cwd)return false;
        const home=observedHome(site,row.home.sessionId);
        return !!home && home.epoch===row.home.epoch && (row.kind==='managed')===(home.epoch!==null);
      },
      async modelAvailable(site,{provider,model},pi){
        const {root,entry}=piPackage(pi.path);
        if(entry!==pi.path || sha(installedBytes(entry))!==pi.sha256)return false;
        const modules=['model-runtime.js','auth-storage.js'].map(name=>join(root,'dist/core',name));
        const stamp=()=>modules.map(path=>sha(installedBytes(path))).join(':');
        const before=stamp();
        const child=spawnSync(process.execPath,['--input-type=module','-e',availability,...modules,provider,model],{
          cwd:site.agentDir,stdio:'ignore',timeout:15000,
          env:{...fixedDeployEnv(),PI_OFFLINE:'1',PI_CODING_AGENT_DIR:site.agentDir}});
        return !child.error && child.status===0 && !child.signal && before===stamp() && sha(installedBytes(entry))===pi.sha256;
      },
      async exact(site,inputs,q){
        const config=readLocalRoamIdentity(site.root),startIdentity=processStartTime(process.pid);
        requireSite(startIdentity && q.target===site.machine && config.machineId===site.machine && config.enabled &&
          config.role===site.role && config.limits.sessionBytes>0,'launch-identity');
        const {binary,env,core}=await connection(site,inputs.core);
        const processInventory=inventory(join(site.root,'herdr'),true);
        const hc=createProductionLocalExactHc({binary,env,probe:processInventory.probe});
        return {hc,dispose:()=>hc.dispose(),clock:{now:Date.now,wait:(ms,signal)=>delay(ms,undefined,{signal})},
          base:{env,core,processInventory,leases:processInventory.leases,processIdentity:{pid:process.pid,startIdentity},
            bootId:localBootId,shell:'/bin/sh',machineId:site.machine,sessionBytes:config.limits.sessionBytes,
            async limits(){
              const values=execFileSync('/bin/sh',['-c','ulimit -Sn; ulimit -Hn'],{env,encoding:'utf8',timeout:5000,maxBuffer:4096})
                .trim().split('\n').map(value=>value==='unlimited'?Infinity:Number(value));
              requireSite(values.length===2 && values.every(v=>v===Infinity || Number.isSafeInteger(v) && v>0) && values[0]<=values[1],'launch-limits');
              return {soft:values[0],hard:values[1]};
            }}};
      },
      async terminalInfo(site,route,terminal){
        const row=await terminalSource(site,route).get(terminal) as {address:string;state:string;pid:number;cwd:string;argv:string[];labels:Record<string,string>};
        requireSite(row.address===terminal && row.state==='live' && Number.isSafeInteger(row.pid) && row.pid>0 && Array.isArray(row.argv) &&
          row.argv.every(a=>typeof a==='string') && row.labels?.['spider.session'] && row.labels['spider.roam.operation'],'launch-terminal');
        return {core:route.coreId,terminal,live:true,cwd:row.cwd,pid:row.pid,argv:row.argv,
          session:row.labels['spider.session'],operation:row.labels['spider.roam.operation']};
      },
      async observeUnbound(site,q,row,route){
        const root=join(site.root,'herdr'),processes=inventory(root,true),sessionId=row.home.sessionId;
        const started=strictFleetJson(privateBytes(artifactPath(site,q.run,q.action,'act','exact-0.json'),65536)) as {action:string;result:{attemptId:string}};
        requireSite(started.action==='exact-attempt' && started.result.attemptId,'launch-attempt');
        const {binary,env}=await connection(site,route),hc=createProductionLocalExactHc({binary,env,probe:processes.probe});
        try{
          const sample=await inventorySnapshot(processes);
          if(await inspectIdLock(root,sessionId) || sample.records.some(r=>r.sessionId===sessionId))return 'present';
          const panes=await hc.terminals(q.action,{includeFinished:true,signal:AbortSignal.timeout(5000),anyLaunchLabel:{sessionId,attemptId:started.result.attemptId}});
          if(panes.terminals.some(p=>p.state==='live'))return 'present';
          await connection(site,route);
          // Replay retains the original labels. Empty searches alone cannot
          // rule out an unregistered terminal after a lost core response.
          return 'unknown';
        }finally{await hc.dispose();}
      },
    },
  };
}
