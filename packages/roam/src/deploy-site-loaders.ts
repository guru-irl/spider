import {fixedDeployEnv} from './deploy-owner';
import {spawnSync} from 'node:child_process';
import {lstatSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {createTerminalRegistry,type LaunchEnvironment} from '@spider/herdr/sessions/registry';
import {assertLegacyLoaderEvidence,type LoaderEvidence} from './deploy-ledger-bootstrap';
import {captureLegacyShim,inertNotice,type ShimSnapshot} from './deploy-legacy-shim';
import {piPackage,servicePi} from './deploy-preflight';
import {parseReleaseManifest} from './deploy-release';
import type {RetainedSite} from './deploy-site-record';
import {installedBytes,sha} from './deploy-site-physical';
import {canonicalJson,strictFleetJson,type Site} from './deploy-wire';
import {privateBytes} from './fleet-observe';

type Route=LaunchEnvironment & {cwd:string};
type LoaderInput={site:Site;pi:string;shim:ShimSnapshot;settingsSha256:string;projects:readonly string[];recovery:readonly Route[]};
function check(ok:unknown):asserts ok {if(!ok)throw Error('legacy-loader-unverified');}

class ProjectCommand extends Error {
  constructor(){super('legacy-loader-project-command');}
}
// Session directories are not trusted Pi projects. Only the two loader
// declarations may cross into the resolver, even in the trusted comparison.
function projectSettings(bytes:Buffer):string {
  const settings=strictFleetJson(bytes);
  check(settings && typeof settings==='object' && !Array.isArray(settings));
  if(['npmCommand','shellPath','shellCommandPrefix','externalEditor'].some(key=>Object.hasOwn(settings,key)))throw new ProjectCommand();
  return canonicalJson(Object.fromEntries(Object.entries(settings).filter(([key])=>key==='extensions' || key==='packages')));
}

// Settings are snapshots, not writable Pi storage. Resolve both trust modes:
// ignoring a project can reveal a global package shadowed by that project.
const resolver=`import {pathToFileURL} from 'node:url';import {lstatSync,readFileSync,realpathSync} from 'node:fs';
const [manager,settings,agentDir]=process.argv.slice(1);
const {DefaultPackageManager}=await import(pathToFileURL(manager).href);
const {SettingsManager}=await import(pathToFileURL(settings).href);
const {global,projects}=JSON.parse(readFileSync(0,'utf8')),rows=[];
for(const {cwd,project} of projects)for(const projectTrusted of [false,true]){
  const storage={withLock(scope,read){if(read(scope==='global'?global:project) !== undefined)throw Error()}};
  const settingsManager=SettingsManager.fromStorage(storage,{projectTrusted});
  if(settingsManager.drainErrors().length)throw Error();
  const pm=new DefaultPackageManager({cwd,agentDir,settingsManager});
  // Pi can omit a linked package entry from its winning extension list.
  // No package extension route is enrolled for this legacy cut.
  for(const {installedPath} of pm.listConfiguredPackages()){
    if(!installedPath)throw Error();
    if(realpathSync(installedPath)!==installedPath || !lstatSync(installedPath).isDirectory())throw Error();
    const manifest=JSON.parse(readFileSync(installedPath+'/package.json','utf8'));
    if(manifest.pi?.extensions!==undefined || lstatSync(installedPath+'/extensions',{throwIfNoEntry:false}))throw Error();
  }
  const {extensions,installFailures}=await pm.resolve(async()=> 'error');
  if(installFailures.length)throw Error();
  rows.push(extensions.filter(e=>e.enabled).map(({metadata,path})=>({path,source:metadata.source,origin:metadata.origin,scope:metadata.scope})));
}
process.stdout.write(JSON.stringify(rows));`;

export function resolveSiteLoaders(input:LoaderInput):LoaderEvidence {
  try{
    const {site:{agentDir},shim,recovery}=input;
    check(shim.path===join(agentDir,'extensions/spider.ts') && recovery.every(row=>row.agentDirectory===agentDir && !row.extensionArguments.length));
    const projects=[...new Set([...input.projects,...recovery.map(row=>row.cwd)])].sort();
    check(projects.length>0 && projects.length<=1024);
    const core=join(piPackage(input.pi).root,'dist/core');
    const modules=['package-manager.js','settings-manager.js'].map(name=>join(core,name));
    const stamps=()=>modules.map(path=>sha(installedBytes(path))).join(':');
    const before=stamps();
    function snapshot(){
      const global=privateBytes(join(agentDir,'settings.json'),4*1024*1024);
      check(sha(global)===input.settingsSha256);
      return canonicalJson({global:global.toString('utf8'),projects:projects.map(cwd=>{
        check(realpathSync(cwd)===cwd && lstatSync(cwd).isDirectory());
        const path=join(cwd,'.pi/settings.json');
        if(!lstatSync(path,{throwIfNoEntry:false}))return {cwd};
        const bytes=installedBytes(path,4*1024*1024);
        return {cwd,project:projectSettings(bytes),sha256:sha(bytes)};
      })});
    }
    const data=snapshot();check(Buffer.byteLength(data)<=8*1024*1024);
    const child=spawnSync(process.execPath,['--input-type=module','-e',resolver,...modules,agentDir],{
      cwd:agentDir,input:data,timeout:15000,maxBuffer:2*1024*1024,
      env:{...fixedDeployEnv(),PI_OFFLINE:'1',PI_CODING_AGENT_DIR:agentDir}});
    check(child.status===0 && !child.signal && !child.error && before===stamps() && snapshot()===data);
    const rows=strictFleetJson(child.stdout);
    check(Array.isArray(rows) && rows.length===2*projects.length);
    // Only a single top-level user shim is approved. A second extension can
    // import the bundle under any name, including a link or a package alias.
    const sources=new Set<string>();
    for(const matches of rows){
      check(Array.isArray(matches) && matches.length===1);
      const [entry]=matches;
      check(entry.path===shim.path && entry.scope==='user' && entry.origin==='top-level' && (entry.source==='auto' || entry.source==='local'));
      sources.add(entry.source);
    }
    const evidence:LoaderEvidence={active:[shim.path],routes:[
      {kind:'implicit',complete:true,paths:sources.has('auto')?[shim.path]:[]},
      {kind:'explicit',complete:true,paths:sources.has('local')?[shim.path]:[]},
      {kind:'package',complete:true,paths:[]},
      {kind:'recovery',complete:true,paths:recovery.length?[shim.path]:[]},
    ]};
    const live=assertLegacyLoaderEvidence(evidence);
    check(live.dev===shim.dev && live.ino===shim.ino && live.mode===shim.mode && live.sha256===shim.sha256);
    return evidence;
  }catch(error){if(error instanceof ProjectCommand)throw error;throw Error('legacy-loader-unverified');}
}

export async function siteLoaders(record:RetainedSite):Promise<LoaderEvidence>{
  const {snapshot,site,run,sessions,managers}=record;
  const pi=servicePi(site,snapshot.jobs,parseReleaseManifest(record.manifest).pi);
  const registry=createTerminalRegistry(join(site.root,'herdr'));
  const mappings=async()=> (await registry.list((_file,error)=>{throw error;})).filter(({owner})=>
    owner.terminal.coreId===managers.route.coreId && owner.terminal.socket===managers.route.socket &&
    sessions.some(s=>s.home.sessionId===owner.sessionId)).map(({environment,owner})=>({...environment,cwd:owner.cwd,session:owner.sessionId}));
  const recovery=await mappings();
  check(sessions.every(s=>recovery.some(m=>m.session===s.home.sessionId && m.cwd===s.cwd)));
  const shim=captureLegacyShim(snapshot.loader),pin=snapshot.shim;
  const paused=record.state.targets.find(t=>t.target===site.machine)?.history.some(e=>e.intent.step==='pause' && e.result?.kind==='success');
  check(shim.path===pin.path && (paused && shim.bytes.equals(inertNotice(run)) ||
    shim.dev===pin.dev && shim.ino===pin.ino && shim.mode===pin.fileMode && shim.sha256===pin.sha256));
  const evidence=resolveSiteLoaders({site,pi,shim,recovery,settingsSha256:snapshot.settingsSha256,projects:[site.root,...sessions.map(s=>s.cwd)]});
  check(canonicalJson(await mappings())===canonicalJson(recovery));
  return evidence;
}
