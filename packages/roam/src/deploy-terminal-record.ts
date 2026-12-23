import type {CoreEpoch} from './deploy-inhibit';
import type {DeployPolicy,LaunchPin} from './deploy-ledger-policy';
import {createHash} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {basename,dirname,isAbsolute,join} from 'node:path';
import type {PiSpawnRequest} from '@spider/herdr/sessions/launcher';
import type {TrialEvidence} from './deploy-cut-approval';
import {artifactPath,canonicalJson,strictFleetJson,type Site} from './deploy-wire';
import {privateBytes,publishEvidence} from './fleet-observe';
import {isMachineId} from './machine-id';
import { isSessionId } from './session-id';
import {observedFile} from './deploy-site-producers';

const encode=(x:unknown)=>Buffer.from(canonicalJson(x));
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const digest=(x:unknown)=>hash(encode(x));
const same=(a:unknown,b:unknown)=>encode(a).equals(encode(b));
const reserved=['SPIDER_DEPLOY_LAUNCH_FILE','SPIDER_HERDR_HANDOFF_FILE'] as const;
export const launchEnvironmentKeys:readonly string[]=['PI_CODING_AGENT_DIR','SPIDER_GLOBAL_ROOT','PI_SUBAGENT_CHILD','TEAMS_ROUTER','SPIDER_ROAM_PI','PI_INTERCOM_STABLE_ID'];
type Values=Record<string,string>;
export type AdmissionPaths=Record<typeof reserved[number],string>;
export type TerminalDefinition={keep:boolean;argv:string[];cwd:string;restart_env:Values;labels:Values};
export type TerminalIdentity={session:string;file:string;cwd:string;boot:string;pid:number;birth:string;address:string;created_ms:number};
type Holder={instance:string;pid:number;birth:string};
type Capture={epoch?:CoreEpoch;owner:TerminalIdentity;record:TerminalDefinition;holder:Holder;pi:string;piSha256:string;router:boolean};
export type TerminalLaunch=Capture & {sha256:string};
export type LaunchSource={
  get(address:string):Promise<unknown>;
  holder(instance:string|null,parent:number):Promise<Holder>;
  process(pid:number):Promise<{pid:number;birth:string;parent:number;pi:boolean;env:Values|null}>;
};
export type SpentReceipt={originalSha256:string;launchSha256:string;address:string;created_ms:number;added:AdmissionPaths};
type Previous={run:string;action:string;session:string;bound:{pid:number;birth:string;boot:string};replay:SpentReceipt};
function check(ok:unknown,reason='unavailable'):asserts ok {if(!ok)throw Error(`trial-launch-${reason}`);}
function reservedKeys(argv:string[],env:Values):void {
  check(!reserved.some(key=>Object.hasOwn(env,key) || argv.some(arg=>arg.includes(key))),'reserved');
}
function values(v:unknown):v is Values {
  return !!v && typeof v==='object' && !Array.isArray(v) && Object.entries(v).every(([k,x])=>k && !k.includes('\0') && typeof x==='string' && !x.includes('\0'));
}
export function definition(raw:unknown):TerminalDefinition {
  const t=raw as TerminalDefinition & {state:string;line?:unknown};
  check(t && t.state==='live' && typeof t.keep==='boolean' && t.line==null && Array.isArray(t.argv) && t.argv.length>0 && t.argv.length<=1024 &&
    t.argv.every(arg=>typeof arg==='string' && !arg.includes('\0')) && typeof t.cwd==='string' && isAbsolute(t.cwd) && values(t.labels));
  // Herdr omits an empty restart_env on the wire.
  const env=Object.hasOwn(t,'restart_env')?t.restart_env:{};
  check(values(env) && Object.keys(env).every(k=>!k.includes('=')));
  const record={keep:t.keep,argv:t.argv,cwd:t.cwd,labels:t.labels,restart_env:env};
  check(encode(record).length<=65536);
  return structuredClone(record);
}
function stripped(site:Site,run:string,action:string,record:TerminalDefinition):AdmissionPaths {
  const env=record.restart_env,dir=dirname(artifactPath(site,run,action,'act','request.json'));
  const added={SPIDER_DEPLOY_LAUNCH_FILE:env.SPIDER_DEPLOY_LAUNCH_FILE,SPIDER_HERDR_HANDOFF_FILE:env.SPIDER_HERDR_HANDOFF_FILE};
  const token=added.SPIDER_DEPLOY_LAUNCH_FILE;
  check(typeof token==='string' && /^launch-[a-f0-9]{32}\.token$/.test(basename(token)) && token===join(dir,basename(token)) &&
    added.SPIDER_HERDR_HANDOFF_FILE===join(dir,'handoff.json'),'reserved');
  for(const key of reserved){
    check(!lstatSync(added[key],{throwIfNoEntry:false}),'unspent');
    delete env[key];
  }
  return added;
}
/** Only the earlier trial selected by applyTrial and revalidated by the site can supply this ref. */
export function completedTrialLaunch(site:Site,trial:TrialEvidence,session:string):Previous {
  try {
    const run=trial.cut.attempt;
    function read(ref:TrialEvidence['receipt']){
      const {from,artifact}=ref;
      check(from.run===run && from.slot==='act');
      const data=privateBytes(artifactPath(site,run,from.action,from.slot,artifact.name),1048576);
      check(artifact.bytes===data.length && artifact.sha256===hash(data));
      const parsed=strictFleetJson(data);check(data.equals(encode(parsed)));return parsed;
    }
    check(trial.cut.mode==='trial' && trial.receipt.artifact.name==='trial.json');
    type Binding={replay:SpentReceipt;run:string;session:string;pid:number;birth:string;boot:string;launch:TrialEvidence['receipt']};
    const receipt=read(trial.receipt) as {version:number;cut:unknown;from:unknown;plan:unknown;recovery?:unknown;restored:{prior:{machine:string};bindings:Binding[]}[]};
    check(receipt.version===1 && receipt.plan && !receipt.recovery && same(receipt.cut,trial.cut) && same(receipt.from,trial.receipt.from));
    const sites=receipt.restored.filter(s=>s.prior.machine===site.machine);check(sites.length===1);
    const matches=sites[0].bindings.filter(b=>b.session===session),b=matches[0];
    check(matches.length===1 && b.run===run && /^launch-[0-9]+\.json$/.test(b.launch.artifact.name));
    const prior=read(b.launch) as Previous & {terminal:{prior:string;new:string}};
    check(validReplay(prior.replay) && same(b.replay,prior.replay) && prior.run===run && prior.action===b.launch.from.action && prior.session===session && prior.terminal.new===prior.replay.address &&
      same(prior.bound,{pid:b.pid,birth:b.birth,boot:b.boot}));
    verifySpentReceipt(site,run,prior.action,session,prior.terminal.prior,prior.terminal.new,prior.replay);
    return prior;
  }catch{throw Error('trial-launch-unauthenticated');}
}
function checkedEnv(site:Site,owner:TerminalIdentity,record:TerminalDefinition,actual:Values|null){
  const {restart_env}=record,env={...restart_env};
  reservedKeys(record.argv,env);
  // Real terminals start pi in several plain ways: directly, through env, or
  // through a login shell that execs it. A shell form is accepted only when its
  // one command is `exec` followed by plain words, so splitting on spaces is exact.
  let argv=record.argv;
  if(argv.length===3 && /^\/bin\/(?:zsh|bash|sh)$/.test(argv[0]) && /^-l?i?c$/.test(argv[1]) && /^exec [A-Za-z0-9_\/.:=@+,-]+(?: [A-Za-z0-9_\/.:=@+,-]+)*$/.test(argv[2]))
    argv=argv[2].split(' ').slice(1);
  let i=0;
  if(argv[0]==='/usr/bin/env' || argv[0]==='env'){
    i++;
    const seen=new Set<string>();
    while(i<argv.length && /^[A-Za-z_][A-Za-z_0-9]*=/.test(argv[i])){
      const arg=argv[i++],eq=arg.indexOf('='),key=arg.slice(0,eq),value=arg.slice(eq+1);
      check(!seen.has(key) && (!Object.hasOwn(env,key) || env[key]===value),'environment');
      env[key]=value;seen.add(key);
    }
  }
  if(argv[i] && isAbsolute(argv[i]) && basename(argv[i])==='node' && argv[i+1] && basename(argv[i+1])==='pi') i++;
  const program=argv[i++],at=argv.indexOf('--session',i);
  check(program && isAbsolute(program) && basename(program)==='pi' && record.cwd===owner.cwd && at>=i &&
    argv.lastIndexOf('--session')===at && (argv[at+1]===owner.file || argv[at+1]===owner.session) && !argv.some(a=>a.startsWith('--session=')));
  const pi=realpathSync(program);
  for(const key of launchEnvironmentKeys)if(actual!==null)check(actual[key]===env[key],'environment');
  check((!env.SPIDER_GLOBAL_ROOT || env.SPIDER_GLOBAL_ROOT===site.root) && (!env.PI_CODING_AGENT_DIR || env.PI_CODING_AGENT_DIR===site.agentDir) &&
    (!env.PI_SUBAGENT_CHILD || env.PI_SUBAGENT_CHILD==='0'),'environment');
  const router=env.TEAMS_ROUTER==='1';
  if(router){
    const tools=argv.indexOf('--tools',i);
    check(env.SPIDER_ROAM_PI && env.PI_INTERCOM_STABLE_ID && tools>=i && tools===argv.lastIndexOf('--tools') &&
      /^[\w.-]+(?:,[\w.-]+)*$/.test(argv[tools+1]??''),'environment');
  }
  return {pi,router,piSha256:hash(observedFile(pi,256*1024*1024))};
}
export async function readTerminalLaunch(site:Site,route:{coreId:string;socket:string},owner:TerminalIdentity,source:LaunchSource,prior?:Previous,
    inhibited?:{epoch:CoreEpoch;address:string;createdAt:number;pid:number;birth:string;keep:boolean}):Promise<TerminalLaunch>{
  if(inhibited && (inhibited.address!==owner.address || inhibited.createdAt!==owner.created_ms || inhibited.pid!==owner.pid ||
      inhibited.birth!==owner.birth || typeof inhibited.keep!=='boolean'))throw Error('terminal-drift');
  try {
    check(isSessionId(owner.session) && route.coreId && route.socket && /^[\w-]{1,64}$/.test(owner.address));
    const live=await source.process(owner.pid);
    const raw=await source.get(owner.address) as TerminalIdentity & {holder:string};
    const record=definition(raw);
    check(raw.address===owner.address && raw.pid===owner.pid && raw.created_ms===owner.created_ms &&
      live.pi && live.pid===owner.pid && live.birth===owner.birth,'owner');
    // Herdr core 0.1.23 omits the holder from terminal records; the holder is
    // then the one that hosts the Pi's parent process.
    const holder=await source.holder(raw.holder ?? null,live.parent);
    check((raw.holder==null || holder.instance===raw.holder) && holder.pid===live.parent && holder.birth && same(live,await source.process(owner.pid)),'holder');
    // At stop the live switch is off. Only the authenticated pre-pause inventory
    // supplies the original setting for replay and comparison with the trial.
    if(inhibited){
      check(record.keep===false,'stale');
      record.keep=inhibited.keep;
    }
    if(prior){
      const {replay}=prior;
      check(prior.session===owner.session && prior.bound.pid===owner.pid && prior.bound.birth===owner.birth && prior.bound.boot===owner.boot &&
        replay.address===owner.address && replay.created_ms===owner.created_ms,'stale');
      const added=stripped(site,prior.run,prior.action,record);
      const original=strictFleetJson(privateBytes(file(site,prior.run,replay.launchSha256),131072)) as Capture;
      check(same(added,replay.added) && digest(record)===replay.originalSha256 && digest(original)===replay.launchSha256 &&
        same(record,original.record),'stale');
    }
    const capture={...(inhibited?{epoch:inhibited.epoch}:{}),owner,holder,record,...checkedEnv(site,owner,record,live.env)};
    const again=await source.get(owner.address) as TerminalIdentity & {holder:string};
    check(again.address===raw.address && again.created_ms===raw.created_ms && again.pid===raw.pid && again.holder===raw.holder &&
      same(holder,await source.holder(raw.holder ?? null,live.parent)) && same(definition(raw),definition(again)),'stale');
    return {...capture,sha256:digest(capture)};
  }catch(e){
    if(e instanceof Error && /^trial-launch-(unavailable|environment|owner|holder|reserved|stale|unspent)$/.test(e.message))throw e;
    throw Error('trial-launch-unavailable');
  }
}
function file(site:Site,run:string,sha:string){
  check(isMachineId(run) && /^[a-f0-9]{64}$/.test(sha));return join(site.runDir,run,`terminal-${sha}.json`);
}
export function saveTerminalLaunch(site:Site,run:string,value:TerminalLaunch,expected:string):string {
  const {sha256,...body}=value,data=encode(body),path=file(site,run,expected);
  check(sha256===expected && hash(data)===expected,'stale');
  if(!lstatSync(path,{throwIfNoEntry:false}))publishEvidence(path,data);
  check(privateBytes(path,131072).equals(data),'stale');return sha256;
}
export function capturedLaunch(site:Site,run:string,sha256:string,session:string):TerminalLaunch {
  const bytes=privateBytes(file(site,run,sha256),131072);
  check(hash(bytes)===sha256,'stale');
  const body=strictFleetJson(bytes) as Capture;
  check(isSessionId(session) && typeof body.record.keep==='boolean' && body.owner.session===session && same(checkedEnv(site,body.owner,body.record,null),
    {pi:body.pi,router:body.router,piSha256:body.piSha256}),'stale');
  return {...body,sha256};
}
export function loadTerminalLaunch(site:Site,run:string,sha256:string,session:string,pi:string):TerminalLaunch {
  const value=capturedLaunch(site,run,sha256,session);
  check(value.pi===realpathSync(pi),'stale');
  return value;
}
export type ReplayRequest=PiSpawnRequest & ({replay:true;keep:boolean;epoch?:CoreEpoch}|{replay?:never;keep?:never});
export function terminalReplay(request:PiSpawnRequest,launch:TerminalLaunch,paths:AdmissionPaths):ReplayRequest {
  const {argv,cwd,restart_env,labels,keep}=launch.record;
  reservedKeys(argv,restart_env);
  check(request.terminal && request.sessionId===launch.owner.session && request.sessionFile===launch.owner.file && request.cwd===cwd &&
    Object.keys(paths).sort().join()===reserved.join() && reserved.every(k=>isAbsolute(paths[k])));
  return {...request,replay:true,keep,epoch:launch.epoch,argv,cwd,terminal:{...request.terminal,labels},env:{...restart_env,...paths}};
}
export function spentReceipt(site:Site,run:string,action:string,launch:TerminalLaunch,live:unknown):SpentReceipt {
  const record=definition(live),added=stripped(site,run,action,record);
  const {address,created_ms}=live as TerminalIdentity;
  check(same(launch.record,record) && typeof address==='string' && /^[\w-]{1,64}$/.test(address) && Number.isSafeInteger(created_ms) && created_ms>0,'stale');
  return {originalSha256:digest(record),launchSha256:launch.sha256,address,created_ms,added};
}

export function validReplay(value:unknown):value is SpentReceipt {
  const v=value as SpentReceipt;
  return !!v && Object.keys(v).sort().join()==='added,address,created_ms,launchSha256,originalSha256' &&
    typeof v.address==='string' && /^[A-Za-z0-9_-]{1,64}$/.test(v.address) && Number.isSafeInteger(v.created_ms) && v.created_ms>0 &&
    typeof v.originalSha256==='string' && /^[a-f0-9]{64}$/.test(v.originalSha256) && typeof v.launchSha256==='string' && /^[a-f0-9]{64}$/.test(v.launchSha256) &&
    values(v.added) && Object.keys(v.added).sort().join()===reserved.join() && reserved.every(k=>isAbsolute(v.added[k]));
}
export function verifySpentReceipt(site:Site,run:string,action:string,session:string,prior:string,next:string,receipt:SpentReceipt,pi?:string):void {
  check(validReplay(receipt) && next===receipt.address);
  const data=privateBytes(file(site,run,receipt.launchSha256),131072);
  check(hash(data)===receipt.launchSha256);
  const body=strictFleetJson(data) as Capture;
  const launch=loadTerminalLaunch(site,run,receipt.launchSha256,session,pi??body.pi);
  check(launch.owner.address===prior && digest(launch.record)===receipt.originalSha256);
  const current={...launch.record,restart_env:{...launch.record.restart_env,...receipt.added}};
  check(same(stripped(site,run,action,current),receipt.added) && same(current,launch.record));
}

export function launchPin({record,piSha256,router,owner}:TerminalLaunch):LaunchPin {
  return {session:owner.session,router,sha256:digest({record,piSha256})};
}
export function checkLaunchCoverage(policy:DeployPolicy,hub:string,context:{router:string;controller:string}):void {
  const pins=new Map<string,LaunchPin>();
  for(const site of Object.values(policy.machines)){
    check(site.launches && site.launches.length===site.restarters.channels.keep.length);
    for(const pin of site.launches){
      check(!pins.has(pin.session) && pin.router===(pin.session===context.router));
      pins.set(pin.session,pin);
    }
  }
  check(pins.get(context.router)?.router && policy.machines[hub]?.launches?.some(p=>p.session===context.controller));
}
