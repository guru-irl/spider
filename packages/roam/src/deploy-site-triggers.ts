import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {createTerminalRegistry} from '@spider/herdr/sessions/registry';
import {findBoundLaunch,readCompletedLaunch} from './deploy-admission';
import {createCoreProbe,createPinnedTerminalKeepClient,pinnedPanes,proveDeployOwner,readRestarterInventory,type CoreEpoch} from './deploy-inhibit';
import type {TerminalPorts} from './deploy-inhibit-compatible';
import type {LedgerObservation,LedgerTrigger} from './deploy-ledger-managers';
import {restarterChannels,type RestarterPolicy} from './deploy-ledger-policy';
import {readMigrationRoster} from './deploy-ledger-site-evidence';
import {observeStaticTriggers,restarterInventory} from './deploy-policy-observe';
import {checkRestarters} from './deploy-restarter-policy';
import type {SiteLaunchGrant} from './deploy-site-launch';
import type {TriggerIO} from './deploy-site-managers';
import type {RetainedSite} from './deploy-site-record';
import {canonicalJson} from './deploy-wire';
import type {ManagerCommandPorts} from './maintenance-jobs';

const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
const restarted='herdr-core-restarted';
function check(ok:unknown,reason='terminal-drift'):asserts ok {if(!ok)throw Error(reason);}

/** Use the same clock as the installed resume-offer, including kernel start ticks. */
export function coreStart(birth:string,linux?:{boot:number;hz:number}):number {
  const start=birth.startsWith('posix:')?Date.parse(birth.slice(6)+' UTC'):
    linux && Number.isSafeInteger(linux.boot) && linux.boot>0 && Number.isSafeInteger(linux.hz) && linux.hz>0 && /^linux:[0-9]+$/.test(birth)?
      linux.boot*1000+Number(birth.slice(6))*1000/linux.hz:NaN;
  check(Number.isFinite(start) && start>0,'core-epoch-unavailable');
  return start;
}
export function checkShellMappings(startedAt:number,mappings:readonly {recordedAt:number;coreStartedAt:number}[]):void {
  for(const row of mappings){
    check(Number.isFinite(row.recordedAt) && Number.isFinite(row.coreStartedAt),'core-epoch-unavailable');
    check(startedAt<=row.recordedAt || startedAt<=row.coreStartedAt,restarted);
  }
}

type Holder={address:string;createdAt:number;pid:number;birth:string};
type Saved={original:Holder;session:string};
/** pinnedPanes reopens the registry and validates holder attachment after the core hello. */
export function terminalSwitches(client:TerminalPorts,epoch:()=>Promise<CoreEpoch>):{
  read(saved:CoreEpoch,panes:readonly Saved[],successor?:(session:string,holder:Holder)=>boolean):Promise<(Saved & {
    holder:Holder|null;finished:boolean;authorized:boolean;enabled:boolean})[]>;
  set(saved:CoreEpoch,pane:Saved,keep:boolean):Promise<void>;
}{
  async function read(saved:CoreEpoch,panes:readonly Saved[],successor?:(session:string,holder:Holder)=>boolean){
    check(same(saved,await epoch()),restarted);
    const roster=await client.roster(),view=await client.snapshot();
    const owners=new Map(roster.map(r=>[r.session,r])),addresses=new Map(view.map(r=>[r.address,r]));
    check(owners.size===roster.length && addresses.size===view.length);
    const result=panes.map(({session,original})=>{
      const old=addresses.get(original.address),binding=owners.get(session);
      check(old && old.createdAt===original.createdAt);
      if(!binding){
        check(!old.live && !old.keep);
        return {session,original,holder:null,finished:true,authorized:true,enabled:false};
      }
      owners.delete(session);
      const {address,createdAt,pid,birth,ownerPid,ownerBirth}=binding,holder={address,createdAt,pid,birth};
      const row=addresses.get(address);
      check(row?.live && row.holder && row.createdAt===createdAt && row.pid===pid && pid===ownerPid && birth===ownerBirth);
      if(address===original.address)check(same(holder,original));
      else check(!old.live && !old.keep && successor?.(session,holder));
      return {session,original,holder,finished:false,authorized:true,enabled:row.keep};
    });
    if(successor){
      check(!owners.size);
      // An interrupted terminal.keep may have reached the core but not the
      // caller's fsync. Reopen the persistent value even when already off.
      for(const {original:{address,createdAt}} of panes){
        if(!addresses.get(address)!.keep)await client.sync(address,createdAt,false);
      }
    }
    check(same(saved,await epoch()),restarted);
    return result;
  }
  async function set(saved:CoreEpoch,pane:Saved,keep:boolean){
    const {original,session}=pane,{address,createdAt,pid,birth}=original;
    const [before]=await read(saved,[pane]);
    check(before.holder && before.enabled!==keep);
    await client.setKeep(address,keep,{...original,session,ownerPid:pid,ownerBirth:birth});
    await client.sync(address,createdAt,keep);
    const [after]=await read(saved,[pane]);
    check(after.holder && after.enabled===keep);
  }
  return {read,set};
}

export function checkTriggerSupport(policy:RestarterPolicy):void{
  for(const channel of restarterChannels){
    for(const pin of policy.channels[channel]){
      if(channel==='keep' && pin.action!=='inhibit' || !['keep','recovery','login','retry','shell'].includes(channel) && pin.action!=='leave')
        throw Error(`unsupported-restarter:${channel}:${pin.id}`);
    }
  }
}

export function siteTriggers(record:RetainedSite,manager:ManagerCommandPorts):TriggerIO {
  const {site,managers,run,snapshot,state}=record,{route}=managers;
  const probe=createCoreProbe(route,manager);
  const client=pinnedPanes(site,route,localBootId,createPinnedTerminalKeepClient(route,manager),probe);
  async function epoch():Promise<CoreEpoch>{
    try{
      const {core,pid}=await probe.status() as {core:{id:string};pid:number};
      check(core.id===route.coreId && Number.isSafeInteger(pid) && pid>0,restarted);
      const birth=await probe.birth(pid);check(birth,'core-epoch-unavailable');
      let linux;
      if(manager.platform==='linux'){
        const result=await manager.run(['/usr/bin/getconf','CLK_TCK']);
        check(!result.code && !result.stderr.length,'core-epoch-unavailable');
        linux={boot:Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat','utf8'))?.[1]),hz:Number(result.stdout.toString().trim())};
      }
      return {pid,birth,startedAt:coreStart(birth,linux)};
    }catch(e){if(e instanceof Error && e.message==='core-drift')throw Error(restarted);throw e;}
  }
  const switches=terminalSwitches(client,epoch);
  function authorized(session:string,holder:Holder){
    const generation=record.approved.generations[site.machine];
    const grants=record.document<SiteLaunchGrant[]>('launches').filter(g=>g.request.step==='restart' && g.request.session===session &&
      g.request.target===site.machine && g.request.run===run && state.roots.some(r=>r.intent.action===g.root && r.intent.step==='restore' && r.intent.target===site.machine));
    check(grants.length===1);
    const action=grants[0].request.action;
    const bound=findBoundLaunch(site.root,run,generation,session)??readCompletedLaunch(site.root,run,generation,session,action);
    return !!bound && bound.pid===holder.pid && bound.birth===holder.birth && bound.permit.action===action;
  }
  return {async sample(core,id){
    check(id===run && same(core,route));
    const observed=await epoch(),policy=snapshot.restarters;
    checkTriggerSupport(policy);
    const paused=state.targets.find(t=>t.target===site.machine)?.history.some(e=>e.intent.step==='pause');
    if(paused){
      const {inputs:{external}}=readMigrationRoster(state,site);
      const saved=readRestarterInventory(site,external.from,external.artifact);
      check(saved.core.id===route.coreId && saved.core.epoch && same(saved.core.epoch,observed),restarted);
    }
    const mappings=await createTerminalRegistry(join(site.root,'herdr')).list((_file,error)=>{throw error;});
    checkShellMappings(observed.startedAt,mappings.filter(m=>m.owner.terminal.coreId===route.coreId && m.owner.terminal.socket===route.socket &&
      record.sessions.some(s=>s.home.sessionId===m.owner.sessionId)));
    const panes=await switches.read(observed,record.sessions.map(s=>{
      check(s.home.owner && s.launcher==='herdr-pane' && s.core===route.coreId);
      return {session:s.home.sessionId,original:{address:s.terminal,createdAt:s.createdAt,...s.home.owner}};
    }),authorized);
    const input=await observeStaticTriggers(site,manager,managers);
    // The recovery grant is for the original switch, not the temporarily disabled value.
    const baseline=panes.map(({original,session,enabled,finished})=>{
      const keep=policy.channels.recovery.some(pin=>pin.id===original.address);
      if(!paused)check(!finished && keep===enabled);
      return {...original,session,keep,resume:null};
    });
    checkRestarters(policy,restarterInventory(manager.uid,{...input,panes:baseline}));
    let owner:LedgerObservation['owner']=null;
    if(site.role==='hub'){
      const proof=await proveDeployOwner(site,run,{uid:manager.uid,run:argv=>manager.run(argv),birth:probe.birth});
      check(same(proof.route,route),restarted);
      owner={pid:proof.pid,label:proof.label,birth:proof.birth};
    }
    const triggers:LedgerTrigger[]=[],expected:LedgerObservation['expected'][number][]=[];
    for(const channel of restarterChannels)for(const pin of policy.channels[channel]){
      const key={channel,label:pin.id,definition:pin.definitionSha256};
      if(!['keep','recovery','login','retry','shell'].includes(channel)){
        check(pin.action==='leave');
        const row={...key,unrelated:key.definition};expected.push(row);triggers.push(row);continue;
      }
      expected.push({...key,owned:true});
      if(channel==='keep'){
        const pane=panes.find(p=>p.original.address===pin.id);check(pane);
        triggers.push({...key,channel,...pane,queued:false,active:false,persistent:true});
      }else if(channel==='login' || channel==='retry')triggers.push({...key,channel,linked:'service'});
      else if(channel==='shell' || channel==='recovery')triggers.push({...key,channel,linked:'core-and-keep'});
      else throw Error('unsupported-restarter');
    }
    check(same(observed,await epoch()),restarted);
    return {core,epoch:observed,boot:await localBootId(),owner,expected,triggers,
      coverage:{login:true,retry:true,timer:true,target:true,router:true,watchdog:true,shell:true,recovery:true,resume:true,cron:true,side:true,keep:true}};
  },async setKeep(frame,pane,enabled){await switches.set(frame.epoch,pane,enabled);},
  async setTrigger(){throw Error('unsupported-restarter');}};
}
