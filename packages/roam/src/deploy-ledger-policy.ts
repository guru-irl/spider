import {nativeClosureRelPaths} from './deploy-v14-native-closure';
import type {NativePolicy} from './deploy-native-policy';
import { allowApplyStop, applyRestoreSettled, changedTrialSites, requireApplyUnlatched, trialSettled, trialView, type MigrationState, type Pin } from './fleet-migration';
import { canonicalJson, strictFleetJson, type Site } from './deploy-wire';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isMachineId } from './machine-id';
import type { TrialPolicyBindings } from './deploy-ledger-journal-bindings';
import { trialBarrier, replayTrial } from './deploy-migration-record';

export type DeployManagerPolicy={action?:'inhibit'|'leave';baseline?:'enabled'|'disabled';kind:'launchd'|'systemd';id:string;owner:number;route:{coreId:string;socket:string}};
export const restarterChannels=['login', 'retry', 'timer', 'target', 'router', 'watchdog', 'shell', 'recovery', 'resume', 'cron', 'side', 'keep'] as const;
export type RestarterChannel=typeof restarterChannels[number];
export type TriggerPin={id:string;owner:number;definitionSha256:string;action:'inhibit'|'leave'};
export type RestarterPolicy={channels:Record<RestarterChannel,TriggerPin[]>};
export type LaunchPin={session:string;sha256:string;router:boolean};
export type OwnerQuiesce={session:string;command:{path:string;argv:string[];sha256:string};timeoutMs:number;deferMs:number;maxDefers:number};
// One 120 s fence per site, not per owner. Reserve 10 s for closing,
// sampling and final checks, plus the full 15 s TERM wait for every launch.
// The snapshot repeats the policy check against the actual roster.
export const drainBudget=120_000, exitWaitMs=15_000;
export const probeCost=(p:Pick<OwnerQuiesce,'timeoutMs'|'maxDefers'|'deferMs'>):number=>
  p.timeoutMs*(p.maxDefers+1)+p.deferMs*p.maxDefers;
export function fitsProbeBudget(probes:readonly OwnerQuiesce[]|undefined,owners:number):boolean {
  return !probes?.length || probes.reduce((ms,p)=>ms+probeCost(p),0)+10_000+exitWaitMs*owners<=drainBudget;
}
export type DeployMachinePolicy={quiesce?:OwnerQuiesce[];macSwitch?:import('./deploy-mac-switch').MacSwitch;launches?:LaunchPin[];legacy?:import('./deploy-site-producers').LegacyIdentity;native:NativePolicy;platform:'darwin'|'linux';arch:'arm64'|'x64';nodePath:string;restarters:RestarterPolicy;reserveBytes:number;roots:{approved:string[];transcripts:string[];
  formerWriters:{path:string;scope:'worktree'|'repo';project?:string}[];state:string[]};
  managers:DeployManagerPolicy[];shim?:{path:string;sha256:string}};
export type DeployPolicy={v:2;machines:Record<string,DeployMachinePolicy>};

const policyObject=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==='object' && !Array.isArray(v);
const policyKeys=(v:unknown,keys:string):v is Record<string,unknown>=>policyObject(v) && Object.keys(v).sort().join()===keys;
const policyPath=(v:unknown):v is string=>typeof v==='string' && v.length>1 && v.length<=4096 && isAbsolute(v) &&
  resolve(v)===v && !/[\x00-\x1f\x7f]/.test(v);
const policyPaths=(v:unknown):v is string[]=>Array.isArray(v) && v.length<=4096 && v.every(policyPath) && new Set(v).size===v.length;
const policyInside=(root:string,path:string)=>{const r=relative(root,path);return !r || !isAbsolute(r) && r!=='..' && !r.startsWith(`..${sep}`);};
const policyDigest=(v:unknown):v is string=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
function policyCheck(ok:unknown):asserts ok {if(!ok) throw Error('reserve-invalid');}

export class MissingRestarterChannels extends Error {
  constructor(){super('reserve-invalid');}
}
export function hasRestarterChannels(value:unknown):boolean {
  if (!policyObject(value) || !policyObject(value.channels)) return false;
  const channels=value.channels;
  return restarterChannels.every(key=>Array.isArray(channels[key]));
}

/** Parse the exact canonical document; its digest is bound separately by the hub. */
export function parseDeployPolicy(bytes:Buffer):DeployPolicy {
  policyCheck(Buffer.isBuffer(bytes) && bytes.length>0 && bytes.length<=65536);
  const doc=strictFleetJson(bytes);
  policyCheck(policyKeys(doc,'machines,v') && doc.v===2 && policyObject(doc.machines) &&
    Object.keys(doc.machines).length>0 && Object.keys(doc.machines).length<=256 && bytes.equals(Buffer.from(canonicalJson(doc))));
  for(const [machine,value] of Object.entries(doc.machines)) {
    if (policyObject(value) && !hasRestarterChannels(value.restarters)) throw new MissingRestarterChannels();
    policyCheck(isMachineId(machine) && policyObject(value));
    const fields=['arch','managers','native','nodePath','platform','reserveBytes','restarters','roots',
      ...['launches','legacy','shim','macSwitch','quiesce'].filter(key=>Object.hasOwn(value,key))].sort().join();
    if(Object.hasOwn(value,'quiesce')){
      policyCheck(Array.isArray(value.quiesce) && value.quiesce.length<=4096);
      const sessions=new Set<string>();
      for(const probe of value.quiesce){
        policyCheck(policyKeys(probe,'command,deferMs,maxDefers,session,timeoutMs') && isMachineId(probe.session) && !sessions.has(probe.session));
        sessions.add(probe.session);
        const {command,timeoutMs,deferMs,maxDefers}=probe;
        policyCheck(policyKeys(command,'argv,path,sha256') && policyPath(command.path) && policyDigest(command.sha256) &&
          Array.isArray(command.argv) && command.argv.length<=64 && command.argv.every(a=>typeof a==='string' && a.length<=4096 && !/[\x00-\x1f\x7f]/.test(a)));
        policyCheck(typeof timeoutMs==='number' && Number.isSafeInteger(timeoutMs) && timeoutMs>0 && timeoutMs<=30000 &&
          typeof deferMs==='number' && Number.isSafeInteger(deferMs) && deferMs>0 && deferMs<=60000 &&
          typeof maxDefers==='number' && Number.isSafeInteger(maxDefers) && maxDefers>=0 && maxDefers<=100);
      }
    }
    if(Object.hasOwn(value,'launches'))policyCheck(Array.isArray(value.launches) && value.launches.length<=4096 &&
      value.launches.every(p=>policyKeys(p,'router,session,sha256') && isMachineId(p.session) && policyDigest(p.sha256) && typeof p.router==='boolean'));
    const {launches,quiesce}=value as Partial<DeployMachinePolicy>;
    policyCheck(fitsProbeBudget(quiesce,Math.max(launches?.length??0,quiesce?.length??0)));
    policyCheck(policyKeys(value,fields) &&
      (value.platform==='linux' || value.platform==='darwin') && (value.arch==='x64' || value.arch==='arm64') && policyPath(value.nodePath) && value.nodePath.endsWith('/node') && Number.isSafeInteger(value.reserveBytes) && Number(value.reserveBytes)>0 && policyKeys(value.roots,'approved,formerWriters,state,transcripts'));
    if(Object.hasOwn(value,'legacy')){
      const pin=value.legacy;
      policyCheck(policyKeys(pin,'entrySha256,nodeSha256,nodeVersion,treeSha256,version') &&
        policyDigest(pin.entrySha256) && policyDigest(pin.nodeSha256) && policyDigest(pin.treeSha256) &&
        typeof pin.version==='string' && /^\d+\.\d+\.\d+[a-zA-Z0-9.+-]*$/.test(pin.version) &&
        typeof pin.nodeVersion==='string' && /^v\d+\.\d+\.\d+[a-zA-Z0-9.+-]*$/.test(pin.nodeVersion));
    }
    if(Object.hasOwn(value,'macSwitch')){
      const rows=value.macSwitch;
      policyCheck(value.platform==='darwin' && value.legacy && Array.isArray(rows) && rows.length===3 &&
        rows.every((row,i)=>policyKeys(row,'kind,path,sha256') && row.kind===['cli','shim','unit'][i] &&
          policyPath(row.path) && policyDigest(row.sha256)));
    }
    const native=value.native,wanted=nativeClosureRelPaths(value.platform,value.arch);
    policyCheck(policyKeys(native,'files,tree') && policyPath(native.tree) && Array.isArray(native.files) &&
      native.files.length===wanted.length && native.files.every((file,i)=>policyKeys(file,'relPath,sha256,size') &&
        file.relPath===wanted[i] && policyDigest(file.sha256) && Number.isSafeInteger(file.size) &&
        Number(file.size)>0 && Number(file.size)<=256*1024*1024));
    const roots=value.roots as Record<string,unknown>;
    policyCheck(policyPaths(roots.approved) && roots.approved.length>0 && policyPaths(roots.transcripts) &&
      policyPaths(roots.state) && Array.isArray(roots.formerWriters) && roots.formerWriters.length<=4096);
    const covered=(p:string)=>roots.approved instanceof Array && roots.approved.some(root=>policyInside(root,p));
    policyCheck(roots.transcripts.every(covered) && roots.state.every(covered));
    const writers=new Set<string>();
    for(const writer of roots.formerWriters) {
      policyCheck(policyObject(writer) && (policyKeys(writer,'path,scope') || policyKeys(writer,'path,project,scope')) &&
        policyPath(writer.path) && covered(writer.path) && (writer.scope==='repo' || writer.scope==='worktree') &&
        (!Object.hasOwn(writer,'project') || policyPath(writer.project) && covered(writer.project)));
      const key=canonicalJson(writer);policyCheck(!writers.has(key));writers.add(key);
    }
    policyCheck(Array.isArray(value.managers) && value.managers.length>0 && value.managers.length<=4096);
    const managers=new Set<string>();
    for(const manager of value.managers) {
      policyCheck((policyKeys(manager,'id,kind,owner,route') ||
        policyKeys(manager,'action,baseline,id,kind,owner,route') &&
        (manager.action==='leave' && manager.baseline==='disabled' || manager.action==='inhibit' && manager.baseline==='enabled')) && (manager.kind==='launchd' || manager.kind==='systemd') &&
        typeof manager.id==='string' && /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(manager.id) &&
        (manager.kind!=='systemd' || /\.(?:service|socket|target|timer|path|mount|automount|slice|scope)$/.test(manager.id)) &&
        Number.isSafeInteger(manager.owner) && Number(manager.owner)>=0 && policyKeys(manager.route,'coreId,socket') &&
        typeof manager.route.coreId==='string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(manager.route.coreId) && policyPath(manager.route.socket));
      const key=`${manager.kind}:${manager.id}`;policyCheck(!managers.has(key));managers.add(key);
    }
    const restarters=value.restarters,uid=value.managers[0].owner;
    policyCheck(policyKeys(restarters,'channels') && policyKeys(restarters.channels,[...restarterChannels].sort().join()));
    for(const channel of restarterChannels){
      const rows=restarters.channels[channel],seen=new Set<string>();
      policyCheck(Array.isArray(rows) && rows.length<=4096);
      for(const pin of rows){
        policyCheck(policyKeys(pin,'action,definitionSha256,id,owner') && pin.owner===uid && policyDigest(pin.definitionSha256) &&
          (pin.action==='inhibit' || pin.action==='leave') && typeof pin.id==='string' && /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,254}$/.test(pin.id) && !seen.has(pin.id));
        seen.add(pin.id);
      }
    }
    if(Object.hasOwn(value,'shim')) policyCheck(policyKeys(value.shim,'path,sha256') && policyPath(value.shim.path) && policyDigest(value.shim.sha256));
  }
  return doc as DeployPolicy;
}

type Machine=Site['machine'];
type Head={revision:number;specSha256:string;revoked:boolean};
/** Read under the existing journal lock. Revocation must survive loss of the caller. */
export type TrialPolicyIO={
  current(state:MigrationState):Promise<Head>;
  now():Promise<number>;
  refresh(state:MigrationState,pin:Pin):Promise<Pin>;
  revoke(machine:Machine,state:MigrationState):Promise<void>;
  revokeJournal(state:MigrationState):Promise<void>;
};

export function productionApplyStopPolicy(io:TrialPolicyIO):TrialPolicyBindings {
  if (!io?.current || !io.now || !io.refresh || !io.revoke || !io.revokeJournal) throw Error('apply-policy-bindings-missing');
  async function fresh(state:MigrationState,at:number,restore=false){
    requireApplyUnlatched(state);
    const head=await io.current(state),now=await io.now(),revoked=state.events.some(e=>e.kind==='revoke-permits');
    if (!head || head.revision!==state.revision || head.specSha256!==state.specSha256 || state.outcome!=='active' ||
        !Number.isSafeInteger(now) || now<at || at<state.lastAt || head.revoked!==revoked) throw Error('apply-journal-stale');
    if (restore ? !revoked || !applyRestoreSettled(state) : revoked || at<state.spec.cut.window.start || now>state.spec.cut.window.end)
      throw Error('apply-stop-not-authorized');
    return now;
  }
  return {
    async stopDriver(state){
      requireApplyUnlatched(state);
      const sites=state.spec.machines;
      return {run:state,sites,async check(){await fresh(state,state.lastAt);},stopSet:{
        async refresh(pin){
          const now=await fresh(state,state.lastAt);
          const proof=state.proofs.findLast(p=>p.kind==='permit' && canonicalJson(p.pin)===canonicalJson(pin));
          if (!proof || proof.expiresAt<now || !state.events.some(e=>e.kind==='permit' && canonicalJson(e.pin)===canonicalJson(pin)))
            throw Error('apply-permit-missing');
          const actual=await io.refresh(state,pin);
          if(canonicalJson(actual)!==canonicalJson(pin) || proof.expiresAt<await fresh(state,now))throw Error('apply-permit-stale');
          return actual;
        },
        async revoke(){
          const results=await Promise.allSettled([async()=>io.revokeJournal(state),...sites.map(m=>async()=>io.revoke(m,state))].map(async f=>f()));
          const head=await io.current(state);
          if(results.some(r=>r.status==='rejected') || head.specSha256!==state.specSha256 || head.revoked!==true)
            throw Error('apply-revocation-unconfirmed');
        },
      }};
    },
    async authorizePin(){return false;},
    async authorize(state,event,at){
      const restoring=event.kind==='begin' && event.step==='restore';
      await fresh(state,at,restoring);
      if(restoring)return changedTrialSites(state).includes(event.target);
      if(event.kind!=='intent' || event.step!=='stop' || !event.session)return false;
      allowApplyStop(state,event.target,event.session,at);
      return true;
    },
  };
}

export function productionTrialPolicy(io:TrialPolicyIO):TrialPolicyBindings {
  if (!io?.current || !io.now || !io.refresh || !io.revoke || !io.revokeJournal) throw Error('trial-policy-bindings-missing');
  async function fresh(state:MigrationState,at:number,restore=false) {
    trialView(state);
    const head=await io.current(state), now=await io.now();
    if (!head || head.revision!==state.revision || head.specSha256!==state.specSha256 || state.firstApply || state.outcome!=='active' ||
        !Number.isSafeInteger(now) || now<at || at<state.lastAt) throw Error('trial-journal-stale');
    if (restore) {
      if (!state.events.some(e=>e.kind==='revoke-permits') || !head.revoked || !trialSettled(state)) throw Error('trial-revocation-missing');
    } else {
      if (head.revoked!==false || state.events.some(e=>e.kind==='revoke-permits')) throw Error('trial-permits-revoked');
      if (at<state.spec.cut.window.start || now>state.spec.cut.window.end) throw Error('trial-window-closed');
    }
    return now;
  }
  return {
    async stopDriver(state) {
      trialView(state);
      const sites=state.spec.machines;
      return {run:state,sites,async check(){await fresh(state,state.lastAt);},stopSet:{
        async refresh(pin) {
          const now=await fresh(state,state.lastAt);
          const proof=state.proofs.findLast(p=>p.kind==='permit' && canonicalJson(p.pin)===canonicalJson(pin));
          if (!proof || proof.expiresAt<now || !state.events.some(e=>e.kind==='permit' && canonicalJson(e.pin)===canonicalJson(pin)))
            throw Error('trial-permit-missing');
          const actual=await io.refresh(state,pin);
          if (canonicalJson(actual)!==canonicalJson(pin) || proof.expiresAt<await fresh(state,now)) throw Error('trial-permit-stale');
          return actual;
        },
        async revoke() {
          const results=await Promise.allSettled([async()=>io.revokeJournal(state),...sites.map(m=>async()=>io.revoke(m,state))].map(async f=>f()));
          const head=await io.current(state);
          if (results.some(r=>r.status==='rejected') || head.specSha256!==state.specSha256 || head.revoked!==true)
            throw Error('trial-revocation-unconfirmed');
        },
      }};
    },
    async authorizePin(state,action,at) {
      const now=await fresh(state,at), child=state.planned.at(-1);
      if (!child || child.action!==action || child.target!==state.spec.hub || child.step!=='prepare' ||
          !child.inputsSha256 || state.children.some(c=>c.action===action)) return false;
      const verb=child.verb==='pin:backup-a'?'db:backup-a':child.verb==='pin:backup-b'?'db:backup-b':null;
      return !!verb && state.spec.machines.every(m=>state.children.filter(c=>c.target===m && c.parent===child.parent &&
        c.verb===verb && c.result?.outcome==='success').length===1 && state.proofs.some(p=>p.kind==='cold' && p.pin.machine===m && p.expiresAt>=now));
    },
    async authorize(state,event,at) {
      const restore=event.kind==='begin' && event.step==='restore';
      const now=await fresh(state,at,restore);
      if (restore) return changedTrialSites(state).includes(event.target) && (!state.progress.plan || state.children.every(c=>c.result?.outcome==='success') && state.pendingInputs.length===0);
      const view=trialView(state), trial=replayTrial(view.trial.cut,view.trial.events);
      const phase=trialBarrier(trial,view,now);
      if (event.kind==='child') return phase==='prepare' && state.planned.at(-1)?.action===event.action;
      return event.step===phase && state.spec.machines.includes(event.target);
    },
  };
}
