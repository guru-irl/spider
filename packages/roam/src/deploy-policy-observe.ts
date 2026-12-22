import { privateStatePin } from "./deploy-private-state";
import {inspectMacSwitch} from './deploy-mac-switch';
import {terminalSource} from './deploy-terminal-source';
import {launchPin,readTerminalLaunch} from './deploy-terminal-record';
import type {LaunchPin} from './deploy-ledger-policy';
import {createHash} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {observeCoreIdentity} from '@spider/herdr/client/hc';
import {selectedSocket} from '@spider/herdr/client/parse';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {createTerminalRegistry} from '@spider/herdr/sessions/registry';
import {canonicalJson,strictFleetJson,type Site} from './deploy-wire';
import {readLocalRoamIdentity} from './local-identity';
import {loadHerdrConfig} from './host-config';
import {createDeployManagerPorts,createManagerJobs,type ManagerCommandPorts} from './maintenance-jobs';
import {deployEnv} from './deploy-owner';
import {captureLegacyShim} from './deploy-legacy-shim';
import {privateBytes} from './fleet-observe';
import {createCoreProbe,createPinnedTerminalKeepClient,pinnedPanes,proveCoreDirectory} from './deploy-inhibit';
import {registryId} from './deploy-inhibit-compatible';
import {draftInstallation,observeApprovedRoots,observedFile,observeManagerInventory,matchManagerInventory,type ManagerInventoryObservation} from './deploy-site-producers';
import type {DeployMachinePolicy,DeployManagerPolicy,RestarterChannel,RestarterPolicy,TriggerPin} from './deploy-ledger-policy';

const hash=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const digest=(value:unknown)=>hash(canonicalJson(value));
function check(ok:unknown):asserts ok {if(!ok)throw Error('snapshot-restarters');}

async function cron(manager:ManagerCommandPorts):Promise<string[]>{
  const result=await manager.run(['/usr/bin/crontab','-l'],undefined,5000);
  check(result.stdout.length<=128*1024 && result.stderr.length<=4096);
  const decode=new TextDecoder('utf8',{fatal:true}),text=decode.decode(result.stdout),error=decode.decode(result.stderr).trim();
  if(result.code===1 && !text && /^(?:crontab:\s*)?no crontab for [^\r\n]+$/i.test(error))return [];
  check(result.code===0 && !error && !text.includes('\0'));
  return text.split(/\r?\n/).filter(line=>line.trim() && !line.trimStart().startsWith('#')).map(hash);
}

type PaneDefinition={address:string;session:string;createdAt:number;pid:number;birth:string;keep:boolean;resume:unknown};
type TriggerInputs={units:{id:string;sha:string}[];shells:{id:string;sha:string}[];cron:string[];panes:PaneDefinition[]};
/** Derive every channel from the same immutable observations in draft and snapshot. */
export function restarterInventory(owner:number,input:TriggerInputs):RestarterPolicy {
  const channels:RestarterPolicy['channels']={login:[],retry:[],timer:[],target:[],router:[],watchdog:[],shell:[],recovery:[],resume:[],cron:[],side:[],keep:[]};
  function add(channel:RestarterChannel,id:string,definitionSha256:string,action:TriggerPin['action']='inhibit'){
    check(!channels[channel].some(pin=>pin.id===id));
    channels[channel].push({id,owner,definitionSha256,action});
  }
  for(const {id,sha} of input.units){
    if(/^(?:com\.spider\.roam\.hub(?:-v0)?(?:\.[a-f0-9]{16})?|spider-roam-supervisor(?:-v0)?\.service)$/.test(id)){
      add('login',id,sha);add('retry',id,sha);
    }else if(id.endsWith('.timer'))add('timer',id,sha);
    else if(id.includes('watchdog'))add('watchdog',id,sha);
    else if(id.includes('router'))add('router',id,sha);
    else if(id.endsWith('.service'))add('target',id,sha);
    else add('side',id,sha);
  }
  for(const {id,sha} of input.shells)add('shell',id,sha);
  for(const [index,sha] of input.cron.entries())add('cron',`cron-${index}`,sha);
  for(const {address,session,createdAt,pid,birth,keep,resume} of input.panes){
    const holder={address,session,createdAt,pid,birth};
    add('keep',address,digest(holder));
    if(keep)add('recovery',address,digest({holder,keep}));
    if(resume!==null)add('resume',address,digest({holder,resume}));
  }
  for(const pins of Object.values(channels))pins.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  return {channels};
}

export async function observeRestarterPolicy(site:Site,manager:ManagerCommandPorts,inventory:ManagerInventoryObservation,launches?:LaunchPin[]):Promise<RestarterPolicy>{
  const {route}=inventory,probe=createCoreProbe(route,manager),dir=await proveCoreDirectory(route,probe);
  const client=pinnedPanes(site,route,localBootId,createPinnedTerminalKeepClient(route,manager),probe);
  const roster=await client.roster(),live=await client.snapshot();
  if(launches && roster.length){
    const mappings=await createTerminalRegistry(join(site.root,'herdr')).list((_file,error)=>{throw error;});
    const source=terminalSource(site,route),boot=await localBootId();
    for(const {address,session,createdAt,pid,birth,ownerPid,ownerBirth} of roster){
      const rows=mappings.filter(m=>m.owner.sessionId===session && m.owner.terminal.address===address);
      const owner=rows[0]?.owner;
      if(pid!==ownerPid || birth!==ownerBirth || rows.length!==1 || !owner?.sessionFile)throw Error('trial-launch-owner');
      launches.push(launchPin(await readTerminalLaunch(site,route,{address,session,created_ms:createdAt,pid,birth,boot,cwd:owner.cwd,file:owner.sessionFile},source)));
    }
    launches.sort((a,b)=>a.session.localeCompare(b.session));
  }
  const registry=strictFleetJson(privateBytes(join(dir,'terminals.json'),8*1048576)) as {terminals:Record<string,Record<string,unknown>>};
  const panes=roster.map(({address,session,createdAt,pid,birth})=>{
    const row=live.find(t=>t.address===address),saved=registry.terminals[registryId(address)];
    check(row?.live && row.holder && row.pid===pid && row.createdAt===createdAt && saved?.address===address &&
      saved.pid===pid && saved.created_ms===createdAt && saved.keep===row.keep);
    const entries=Object.entries(saved).filter(([key,value])=>/resume/i.test(key) && value!=null);
    return {address,session,createdAt,pid,birth,keep:row.keep,resume:entries.length?Object.fromEntries(entries):null};
  });
  const input=await observeStaticTriggers(site,manager,inventory);
  check(await proveCoreDirectory(route,probe)===dir);
  return restarterInventory(manager.uid,{...input,panes});
}
export async function observeStaticTriggers(site:Site,manager:ManagerCommandPorts,inventory:ManagerInventoryObservation):Promise<Omit<TriggerInputs,'panes'>>{
  const units=inventory.units.map(unit=>{
    check(/\.(?:plist|service|socket|target|timer|path|mount|automount|slice|scope)$/.test(unit.fragment));
    return {id:unit.id,sha:hash(observedFile(unit.fragment,1048576))};
  });
  const home=deployEnv(site).HOME,shells=[];
  check(home);
  for(const name of ['.profile','.bash_profile','.bash_login','.bashrc','.zshenv','.zprofile','.zshrc','.zlogin','.config/fish/config.fish']){
    const file=join(home,name);
    if(lstatSync(file,{throwIfNoEntry:false}))shells.push({id:`shell-${name.slice(1).replaceAll('/','-')}`,sha:hash(observedFile(file,1048576))});
  }
  const lines=await cron(manager);
  return {units,shells,cron:lines};
}

export function validRestarterUnit(value:unknown):value is string {
  return typeof value==='string' && /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(value) &&
    /\.(?:service|socket|target|timer|path|mount|automount|slice|scope)$/.test(value);
}

export async function observeDraft(root:string,machine:string,restarterUnits:readonly string[]=[]):Promise<DeployMachinePolicy>{
  if (!Array.isArray(restarterUnits) || restarterUnits.length>4096 || !restarterUnits.every(validRestarterUnit) ||
      new Set(restarterUnits).size!==restarterUnits.length) throw Error('draft-units');
  const identity=readLocalRoamIdentity(root),config=loadHerdrConfig(root);
  if(identity.machineId!==machine)throw Error('draft-machine');
  const site:Site={root,machine,role:identity.role,agentDir:config.agentDirectory,runDir:join(root,'roam/deploy/runs')};
  const manager=createDeployManagerPorts(site),{platform,uid}=manager;
  check(platform===(site.role==='hub'?'darwin':'linux'));
  if (restarterUnits.length && platform!=='linux') throw Error('draft-units');
  const socket=selectedSocket(process.env);
  const {coreId}=await observeCoreIdentity(config.core.binary,{...deployEnv(site),HC_SOCKET:socket},{timeoutMs:5000});
  const route={socket,coreId},row=(id:string):DeployManagerPolicy=>({kind:platform==='darwin'?'launchd':'systemd',id,owner:uid,route});
  const observe=(rows:DeployManagerPolicy[])=>observeManagerInventory(platform,uid,rows,route,(argv,timeout)=>manager.run(argv,undefined,timeout),manager.directory);
  const jobs=await createManagerJobs(manager).observeJobs(root);
  const requested=[...new Set([...jobs.map(j=>j.label),...restarterUnits])];
  const first=await observe(requested.map(row));
  check(restarterUnits.every(id=>first.listed.includes(id)));
  const managers=first.listed.map(row),inventory=await observe(managers);
  check(matchManagerInventory(managers,inventory) && canonicalJson(first.listed)===canonicalJson(inventory.listed));
  const launches:LaunchPin[]=[],restarters=await observeRestarterPolicy(site,manager,inventory,launches);
  const approved=new Set([site.root,site.agentDir]),transcripts=new Set<string>();
  const runtime=privateStatePin(site);
  if(runtime)approved.add(runtime.path); // Retain dev:ino in the approved root observations.
  for(const name of ['sessions','subagent-sessions']){
    const path=join(site.agentDir,name);if(lstatSync(path,{throwIfNoEntry:false}))transcripts.add(path);
  }
  for(const {owner,environment} of await createTerminalRegistry(join(root,'herdr')).list()){
    check(environment.agentDirectory===site.agentDir);
    if(!lstatSync(owner.cwd,{throwIfNoEntry:false}))continue;
    approved.add(owner.cwd);
    if(owner.sessionFile && lstatSync(dirname(owner.sessionFile),{throwIfNoEntry:false}))transcripts.add(dirname(owner.sessionFile));
  }
  for(const path of transcripts)if(![...approved].some(root=>path===root || path.startsWith(`${root}/`)))approved.add(path);
  observeApprovedRoots([...new Set([...approved,...transcripts])]);
  const {path,sha256}=captureLegacyShim(join(site.agentDir,'extensions/spider.ts'));
  const arch=process.arch;check(arch==='x64' || arch==='arm64');
  const nodePath=realpathSync(process.execPath),installation=await draftInstallation(site,nodePath);
  return {platform,arch,...installation,...(site.role==='hub' && installation.legacy?{macSwitch:inspectMacSwitch(site)}:{}),launches,nodePath,managers,restarters,reserveBytes:1024**3,shim:{path,sha256},
    roots:{approved:[...approved].sort(),transcripts:[...transcripts].sort(),formerWriters:[],state:[]}};
}
