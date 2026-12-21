import {publishedLaunch} from './deploy-published-action';
import {requireApplyUnlatched} from './fleet-migration';
import {installedService} from './deploy-service-replacement';
import {processBirthTime} from './deploy-process-birth';
import {join} from 'node:path';
import {localBootId} from '@spider/herdr/sessions/id-lock';
import {createTerminalRegistry} from '@spider/herdr/sessions/registry';
import {findBoundLaunch,readAdmission,readCompletedLaunch} from './deploy-admission';
import {managers as managerBackend} from './deploy-inhibit-managers';
import {createCoreProbe,createPinnedTerminalKeepClient,pinnedPanes,proveDeployOwner,readRestarterInventory,type CoreEpoch} from './deploy-inhibit';
import type {TerminalPorts} from './deploy-inhibit-compatible';
import type {LedgerObservation,LedgerTrigger} from './deploy-ledger-managers';
import {restarterChannels,type RestarterPolicy} from './deploy-ledger-policy';
import {readMigrationRoster} from './deploy-ledger-site-evidence';
import {observeStaticTriggers,restarterInventory,validRestarterUnit} from './deploy-policy-observe';
import {checkRestarters} from './deploy-restarter-policy';
import {recoveryGrant} from './deploy-recovery-grants';
import type {TriggerIO} from './deploy-site-managers';
import type {RetainedSite} from './deploy-site-record';
import {canonicalJson} from './deploy-wire';
import type {ManagerCommandPorts} from './maintenance-jobs';

const same=(a:unknown,b:unknown)=>canonicalJson(a)===canonicalJson(b);
const restarted='herdr-core-restarted';
function check(ok:unknown,reason='terminal-drift'):asserts ok {if(!ok)throw Error(reason);}

export {coreStart} from './deploy-process-birth';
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

const linkedChannels=['keep','recovery','login','retry','shell'];
export function checkTriggerSupport(policy:RestarterPolicy,platform:ManagerCommandPorts['platform']='linux'):void{
  for(const channel of restarterChannels){
    for(const pin of policy.channels[channel]){
      if(channel==='timer'){
        if(platform==='linux' && pin.action==='inhibit' && validRestarterUnit(pin.id) && pin.id.endsWith('.timer'))continue;
      }else if(linkedChannels.includes(channel) ? channel!=='keep' || pin.action==='inhibit' : pin.action==='leave')continue;
      throw Error(`unsupported-restarter:${channel}:${pin.id}`);
    }
  }
}

export function siteTriggers(record:RetainedSite,manager:ManagerCommandPorts):TriggerIO {
  const {site,managers,run,snapshot,state}=record,{route}=managers;
  const backend=managerBackend(manager,null,site.root);
  const probe=createCoreProbe(route,manager);
  const client=pinnedPanes(site,route,localBootId,createPinnedTerminalKeepClient(route,manager),probe);
  async function epoch():Promise<CoreEpoch>{
    try{
      const {core,pid}=await probe.status() as {core:{id:string};pid:number};
      check(core.id===route.coreId && Number.isSafeInteger(pid) && pid>0,restarted);
      const birth=await probe.birth(pid);check(birth,'core-epoch-unavailable');
      return {pid,birth,startedAt:await processBirthTime(birth,()=>manager)};
    }catch(e){if(e instanceof Error && e.message==='core-drift')throw Error(restarted);throw e;}
  }
  const switches=terminalSwitches(client,epoch);
  function authorized(session:string,holder:Holder){
    const generation=record.approved.generations[site.machine];
    const roots=state.roots.filter(r=>r.intent.step==='restore' && r.intent.target===site.machine);
    const published=!!state.firstApply;
    check(published?roots.length===0:roots.length===1);
    const action=published?publishedLaunch(state,site.machine,session):recoveryGrant(record,roots[0],'restart',session).request.action;
    const bound=findBoundLaunch(site.root,run,generation,session)??readCompletedLaunch(site.root,run,generation,session,action);
    return !!bound && bound.pid===holder.pid && bound.birth===holder.birth && bound.permit.action===action;
  }
  return {async sample(core,id){
    check(id===run && same(core,route));
    const observed=await epoch(),policy=snapshot.restarters;
    checkTriggerSupport(policy,manager.platform);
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
    const replacement=installedService(record);
    // The policy identifies the original switch. Match the live definition
    // to the publication before projecting its login and retry grants.
    const units=input.units.map(unit=>{
      if(!replacement || unit.id!==replacement.label)return unit;
      check(unit.sha===replacement.successor,'manager-definition');
      return {...unit,sha:replacement.prior};
    });
    // The recovery grant is for the original switch, not the temporarily disabled value.
    const baseline=panes.map(({original,session,enabled,finished})=>{
      const keep=policy.channels.recovery.some(pin=>pin.id===original.address);
      if(!paused)check(!finished && keep===enabled);
      return {...original,session,keep,resume:null};
    });
    for(const pin of policy.channels.timer){
      check(units.some(unit=>unit.id===pin.id && unit.sha===pin.definitionSha256),`timer-drift:${pin.id}`);
    }
    checkRestarters(policy,restarterInventory(manager.uid,{...input,units,panes:baseline}));
    let owner:LedgerObservation['owner']=null;
    if(site.role==='hub'){
      const proof=await proveDeployOwner(site,run,{uid:manager.uid,run:argv=>manager.run(argv),birth:probe.birth});
      check(same(proof.route,route),restarted);
      owner={pid:proof.pid,label:proof.label,birth:proof.birth};
    }
    const triggers:LedgerTrigger[]=[],expected:LedgerObservation['expected'][number][]=[];
    for(const channel of restarterChannels)for(const pin of policy.channels[channel]){
      const key={channel,label:pin.id,definition:pin.definitionSha256};
      if(channel==='timer'){
        const {unit,target}=await backend.timer(pin.id);
        const saved=managers.units.find(u=>u.id===pin.id);
        check(saved && unit.path===saved.fragment && unit.sha===pin.definitionSha256 &&
          (paused || unit.active===saved.active && unit.enabled===saved.unitFileState),`timer-drift:${pin.id}`);
        expected.push({...key,owned:true});
        triggers.push({...key,channel,target:target.id,active:unit.active,enabled:unit.enabled==='enabled',queued:false,persistent:true});
        // Triggers is read from the loaded timer, not guessed from its name.
        // This guard has no write authority, even if several timers share it.
        if(!triggers.some(t=>t.channel==='target' && t.label===target.id)){
          const guard={channel:'target' as const,label:target.id,definition:target.sha};
          expected.push({...guard,owned:true});
          triggers.push({...guard,active:false,enabled:false,queued:false,persistent:true});
        }
        continue;
      }
      if(!linkedChannels.includes(channel)){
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
  async setTrigger(frame,trigger,enabled,active){
    const {label}=trigger;
    if(trigger.channel!=='timer' || manager.platform!=='linux' ||
      !snapshot.restarters.channels.timer.some(p=>p.id===label && p.action==='inhibit' && p.definitionSha256===trigger.definition))
      throw Error(`unsupported-restarter:${trigger.channel}:${label}`);
    const {unit,target}=await backend.timer(label);
    const before=frame.triggers.find(t=>t.channel==='timer' && t.label===label);
    check(before && 'active' in before && before.active===unit.active && trigger.enabled===(unit.enabled==='enabled') &&
      unit.sha===trigger.definition && unit.path===managers.units.find(u=>u.id===label)?.fragment && target.id===trigger.target &&
      frame.triggers.some(t=>t.channel==='target' && t.label===target.id && t.definition===target.sha),`timer-drift:${label}`);
    await backend.setTimer(unit,target,enabled,active,async()=>{
      const current=await record.current();
      if(!enabled && !active && current.spec.cut.mode==='apply')requireApplyUnlatched(current);
      const a=await readAdmission(site.root);
      check(a.state==='valid' && a.run===run && a.generation===record.approved.generations[site.machine] &&
        a.mode===(enabled || active?'normal':'closed'),`timer-drift:${label}`);
    });
  }};
}
