import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readdirSync,realpathSync,renameSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it,onTestFinished,vi} from 'vitest';
import * as boot from '@spider/herdr/sessions/id-lock';
import {grantService,readAdmission,revokePermits,setAdmission} from '../deploy-admission';
import * as inhibit from '../deploy-inhibit';
import {ledgerSources} from '../deploy-ledger-managers';
import {checkLedgerInhibition,inhibitLedger,ledgerRestarterPorts,undoLedgerInhibition} from '../deploy-ledger-restarters';
import * as evidence from '../deploy-ledger-site-evidence';
import {managerTransition,recoverJournaledManager} from '../deploy-manager-transition';
import * as owner from '../deploy-owner';
import {restarterInventory} from '../deploy-policy-observe';
import {siteSources} from '../deploy-site-managers';
import * as physical from '../deploy-site-physical';
import {matchManagerInventory,observeManagerInventory} from '../deploy-site-producers';
import type {RetainedSite} from '../deploy-site-record';
import {checkTriggerSupport,siteTriggers} from '../deploy-site-triggers';
import {canonicalJson,parseTrialResponse} from '../deploy-wire';
import * as jobs from '../maintenance-jobs';
import * as migration from '../fleet-migration';
import {deployFakes} from './deploy-fakes';

const supervisor='spider-roam-supervisor-v0.service',autostart='fixture-autostart.timer',watchdog='fixture-watchdog.timer';
const run='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const sha=(id:string)=>createHash('sha256').update(id).digest('hex');
const timerText='[Timer]\nOnCalendar=hourly\nPersistent=false\n[Install]\nWantedBy=timers.target\n';
const definition=(id:string):string=>id.endsWith('.timer')?timerText:id===supervisor?id:'[Service]\nExecStart=/bin/true\n';
const draft=(text=definition)=>restarterInventory(process.getuid!(),{units:[supervisor,autostart,watchdog].map(id=>({id,sha:sha(text(id))})),shells:[],cron:[],panes:[]});

it('accepts both drafted systemd timers, never an unowned timer or a launchd lookalike',()=>{
  const policy=draft();
  expect(()=>checkTriggerSupport(policy)).not.toThrow();
  expect(()=>checkTriggerSupport(policy,'darwin')).toThrow(`unsupported-restarter:timer:${autostart}`);
  policy.channels.timer[0].action='leave';
  expect(()=>checkTriggerSupport(policy)).toThrow(`unsupported-restarter:timer:${autostart}`);
  const service=restarterInventory(501,{units:[{id:'fixture-watchdog.service',sha:sha('unit')}],shells:[],cron:[],panes:[]});
  expect(()=>checkTriggerSupport(service)).toThrow('unsupported-restarter:watchdog:fixture-watchdog.service');
});

it.each(['timer-drift','timer-definition-unsupported'])('carries only bounded timer names in %s holds',reason=>{
  const hold=(id:string)=>parseTrialResponse('refresh',Buffer.from(canonicalJson({kind:'cold-hold',reason:`${reason}:${id}`})));
  expect(hold(watchdog)).toEqual({kind:'cold-hold',reason:`${reason}:${watchdog}`});
  expect(()=>hold('../bad.timer')).toThrow();
  const held={status:'held',reason:`${reason}:${watchdog}`};
  expect(parseTrialResponse('recover-manager',Buffer.from(canonicalJson(held)))).toEqual(held);
});

async function fixture(active=true,enabled=true,text=definition){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'timers-')));
  onTestFinished(()=>{vi.restoreAllMocks();rmSync(root,{recursive:true,force:true});});
  mkdirSync(join(root,'roam'),{mode:0o700});
  writeFileSync(join(root,'roam/config.json'),'{}',{mode:0o600});
  const route={coreId:'first',socket:join(root,'core.sock')},uid=process.getuid!();
  const site={...deployFakes().site,root,runDir:join(root,'runs')};
  function at(key:string){
    const action=key.repeat(64);
    mkdirSync(join(site.runDir,run,action,'act'),{recursive:true,mode:0o700});
    return {run,action,slot:'act'};
  }
  const timers=new Map([[autostart,{active:true,enabled:true}],[watchdog,{active,enabled}]]);
  const target=(id:string)=>id.replace(/\.timer$/,'.service');
  const labels=[supervisor,...timers.keys()],listed=[...labels,target(autostart),target(watchdog)];
  const directory=join(root,'units'),wants=join(directory,'timers.target.wants');
  mkdirSync(wants,{recursive:true,mode:0o700});
  for(const id of listed)writeFileSync(join(directory,id),text(id),{mode:0o600});
  function setEnabled(id:string,on:boolean){
    const timer=timers.get(id)!;
    if(on)symlinkSync(join(directory,id),join(wants,id));
    else unlinkSync(join(wants,id));
    timer.enabled=on;
  }
  for(const [id,timer] of timers)if(timer.enabled)setEnabled(id,true);
  const overrides=new Map<string,{pid?:number;unitFileState?:string}>();
  const state={pid:22,ignore:'',lose:'',queued:'',latched:false},writes:string[]=[];
  const reply=(text:string)=>({code:0,stdout:Buffer.from(text),stderr:Buffer.alloc(0)});
  const manager:jobs.ManagerCommandPorts={platform:'linux',directory,uid,async run(argv){
    if(argv[0]==='/usr/bin/crontab' && argv[1]==='-l')return reply('');
    if(argv[0]!=='/usr/bin/systemctl' || argv[1]!=='--user')throw Error('unexpected command');
    const [verb,id]=argv.slice(2).filter(arg=>arg!=='--quiet');
    if(verb==='list-unit-files'||verb==='list-units')return reply(listed.map(unit=>`${unit} loaded`).join('\n'));
    if(!labels.includes(id) && !timers.has(id.replace(/\.service$/,'.timer')))throw Error(`unexpected unit ${id}`);
    const timer=timers.get(id),override=overrides.get(id),pid=override?.pid??(id===supervisor?state.pid:0);
    if(verb==='show'){
      const fields=[`Id=${id}`,'LoadState=loaded',`ActiveState=${timer?.active||pid?'active':'inactive'}`,
        `FragmentPath=${join(directory,id)}`,`UnitFileState=${override?.unitFileState??(timer?.enabled?'enabled':'disabled')}`];
      if(!timer)fields.push(`MainPID=${pid}`); // A timer has no MainPID property.
      if(argv[4]!=='-p'){
        fields.push(`Job=${state.queued===id?'12':''}`,'DropInPaths=','NeedDaemonReload=no');
        if(timer)fields.push(`Triggers=${target(id)}`);
      }
      return reply(fields.join('\n'));
    }
    const effect=`${verb} ${id}`;writes.push(effect);
    if(state.ignore===effect)return reply('');
    if(timer && (verb==='disable'||verb==='enable'))setEnabled(id,verb==='enable');
    else if(timer && (verb==='stop'||verb==='start'))timer.active=verb==='start';
    else if(id===supervisor && verb==='stop')state.pid=0;
    else throw Error('unexpected effect');
    if(state.lose===effect)throw Error('lost reply');
    return reply('');
  }};
  const expected=labels.map(id=>({id,kind:'systemd' as const,owner:uid,route}));
  const managers=await observeManagerInventory('linux',uid,expected,route,argv=>manager.run(argv));
  expect(matchManagerInventory(expected,managers)).toBe(true);
  vi.spyOn(owner,'deployEnv').mockReturnValue({HOME:root});
  vi.spyOn(boot,'localBootId').mockResolvedValue('boot');
  vi.spyOn(inhibit,'createCoreProbe').mockReturnValue({async status(){return {core:{id:'first'},pid:17};},
    async birth(){return 'posix:Mon Jan 01 12:00:00 2024';},async descriptors(){return [];}});
  vi.spyOn(inhibit,'pinnedPanes').mockReturnValue({async roster(){return [];},async snapshot(){return [];},async setKeep(){throw Error('unexpected keep');},async sync(){throw Error('unexpected sync');}});
  const job=()=>({mode:'supervisor-v0',label:supervisor,definitionSha256:sha(supervisor),node:'/node',path:state.pid?'/service':'',
    active:!!state.pid,pid:state.pid||null,birth:state.pid?String(state.pid):null});
  vi.spyOn(jobs,'createManagerJobs').mockReturnValue({observeJobs:async()=>[job()],verifyDrained:async()=>({ok:!state.pid})} as unknown as ReturnType<typeof jobs.createManagerJobs>);
  vi.spyOn(physical,'verifyServiceProcess').mockResolvedValue(undefined);
  await setAdmission(root,run,'closed');
  const fence=await readAdmission(root);if(fence.state!=='valid')throw Error('missing admission');
  const {generation}=fence;
  const history:{intent:{step:string}}[]=[];
  vi.spyOn(migration,'requireApplyUnlatched').mockImplementation(current=>{if(current.firstApply)throw Error('latched');});
  const record={site,run,managers,snapshot:{restarters:draft(text),jobs:[job()]},sessions:[],approved:{generations:{[site.machine]:generation}},
    current:async()=>({spec:{cut:{mode:'apply'}},firstApply:state.latched}),state:{targets:[{target:site.machine,history}]}} as unknown as RetainedSite;
  const triggers=siteTriggers(record,manager),sources=siteSources(record,triggers,manager);
  const bound={...site,[ledgerSources]:sources};
  const control=inhibit.createRestarterControl(ledgerRestarterPorts(bound,route,manager));
  const from=at('a'),pause=at('b');
  const {name,sha256,bytes}=await control.restarters(bound,from,'migration'),prior={from,artifact:{name,sha256,bytes}};
  history.push({intent:{step:'pause'}});
  vi.spyOn(evidence,'readMigrationRoster').mockReturnValue({inputs:{external:prior},pause} as unknown as ReturnType<typeof evidence.readMigrationRoster>);
  const finish=at('d');
  const undo=(journal:inhibit.InhibitionJournal)=>undoLedgerInhibition(bound,prior,journal,true,{},finish);
  async function prepare(){
    await setAdmission(root,run,'services');
    await grantService(root,{run,generation,label:supervisor,mode:'supervisor-v0',definitionSha256:sha(supervisor)});
  }
  return {root,directory,wants,setEnabled,timers,writes,state,undo,listed,manager,overrides,triggers,history,policy:record.snapshot.restarters,
    observe:()=>sources.observe(site,run),removeReceipt(label:string){
    const saved=inhibit.readRestarterInventory(bound,from,prior.artifact);
    const index=saved.entries.findIndex(row=>row.label===label);
    unlinkSync(join(site.runDir,run,pause.action,pause.slot,`inhibited-${index}.json`));
  },attempt:()=>inhibitLedger(bound,prior,route,pause),
    check:(journal:inhibit.InhibitionJournal,key='c')=>checkLedgerInhibition(bound,prior,journal,route,at(key)),
    recover:()=>recoverJournaledManager(bound,prior,pause,generation,{
      anchor:{head:sha('head'),revision:7,logSha256:sha('log'),preparedSha256:sha('prepared')},async verifyAnchor(){},
      async authorize(){if(state.latched)throw Error('manager-recovery-after-latch');},prepare,
      async birth(pid){return String(pid);},async verifyActive(pid){expect(pid).toBe(state.pid);},async start(){state.pid=23;},
    }),
    async restore(journal:inhibit.InhibitionJournal){
      await prepare();
      await managerTransition(bound,prior,pause,generation).restore(async()=>{state.pid=23;});
      await revokePermits(root,run);
      await setAdmission(root,run,'normal');
      return undo(journal);
    }};
}

it.each([[true,true],[false,true],[true,false],[false,false]])('restores both user timers exactly with watchdog active=%s enabled=%s',async(active,enabled)=>{
  const f=await fixture(active,enabled);
  const result=await f.attempt();
  expect(result.check).toEqual({strictness:'migration',ok:true});
  expect([...f.timers.values()]).toEqual([{active:false,enabled:false},{active:false,enabled:false}]);
  expect(readdirSync(f.wants)).toEqual([]);
  expect(f.writes.at(-1)).toBe(`stop ${supervisor}`);
  expect((await f.check(result.journal!)).ok).toBe(true);
  expect((await f.restore(result.journal!)).ok).toBe(true);
  expect([...f.timers.values()]).toEqual([{active:true,enabled:true},{active,enabled}]);
  expect(readdirSync(f.wants).sort()).toEqual(enabled?[autostart,watchdog]:[autostart]);
  expect(f.writes.filter(w=>w.startsWith('start '))).toEqual(active?[`start ${autostart}`,`start ${watchdog}`]:[`start ${autostart}`]);
});

it.each([watchdog,'fixture-watchdog.service'])('rejects an approved Also grant on %s before inhibition',async unit=>{
  await expect(fixture(true,true,id=>definition(id)+(id===unit?'[Install]\n Also = sibling.service\n':'')))
    .rejects.toThrow(`timer-definition-unsupported:${watchdog}`);
});

it.each([watchdog,'fixture-watchdog.service'])('rejects an approved Alias grant on %s before inhibition',async unit=>{
  await expect(fixture(true,true,id=>definition(id)+(id===unit?`[Install]\nAlias=other.${id.split('.').at(-1)}\n`:'')))
    .rejects.toThrow(`timer-definition-unsupported:${watchdog}`);
});

it.each(['missing','wrong destination','extra wants','alias','disabled with link'])('refuses nonstandard timer links before any write: %s',async kind=>{
  const f=await fixture(),file=join(f.directory,watchdog),link=join(f.wants,watchdog);
  if(kind==='missing' || kind==='wrong destination')unlinkSync(link);
  if(kind==='wrong destination')symlinkSync(join(f.directory,supervisor),link);
  if(kind==='extra wants'){
    const other=join(f.directory,'other.target.wants');mkdirSync(other);
    symlinkSync(`../${watchdog}`,join(other,watchdog));
  }
  if(kind==='alias')symlinkSync(file,join(f.directory,'other.timer'));
  if(kind==='disabled with link')f.timers.get(watchdog)!.enabled=false;
  expect((await f.attempt()).check).toMatchObject({ok:false,reason:`timer-definition-unsupported:${watchdog}`});
  expect(f.writes).toEqual([]);
});

it('refuses a linked wants directory rather than following it outside the unit tree',async()=>{
  const f=await fixture(),outside=join(f.root,'other');
  mkdirSync(outside);
  symlinkSync(join(f.directory,autostart),join(outside,autostart));
  symlinkSync(outside,join(f.directory,'other.target.wants'));
  expect((await f.attempt()).check).toMatchObject({ok:false,reason:`timer-definition-unsupported:${autostart}`});
  expect(f.writes).toEqual([]);
});

it('refuses a matching timer frame without an inhibit pin',async()=>{
  const f=await fixture(),frame=await f.observe();
  const timer=frame.triggers.find(t=>t.label===autostart);
  if(!timer || !('target' in timer))throw Error('missing timer');
  f.policy.channels.timer=f.policy.channels.timer.filter(p=>p.id!==autostart);
  await expect(f.triggers.setTrigger(frame,timer,false,false)).rejects.toThrow(`unsupported-restarter:timer:${autostart}`);
  expect(f.writes).toEqual([]);
});

it('stops issuing effects when admission reopens after disable',async()=>{
  const f=await fixture(),command=f.manager.run,frame=await f.observe();
  const timer=frame.triggers.find(t=>t.label===autostart);
  if(!timer || !('target' in timer))throw Error('missing timer');
  f.manager.run=async(...args)=>{
    const reply=await command(...args);
    if(args[0][2]==='show' && args[0][3]===autostart && f.writes.at(-1)===`disable ${autostart}`)
      await setAdmission(f.root,run,'normal');
    return reply;
  };
  await expect(f.triggers.setTrigger(frame,timer,false,false)).rejects.toThrow(`timer-drift:${autostart}`);
  expect(await readAdmission(f.root)).toMatchObject({state:'valid',mode:'normal'});
  expect(f.writes).toEqual([`disable ${autostart}`]);
});

it.each(['active','enabled'])('refuses an independently %s dispatch service during observation',async state=>{
  const f=await fixture();
  f.overrides.set('fixture-watchdog.service',state==='active'?{pid:42}:{unitFileState:'enabled'});
  await expect(f.observe()).rejects.toThrow(`timer-drift:${watchdog}`);
  expect(f.writes).toEqual([]);
});

it('rejects a changed active state before the pause is recorded',async()=>{
  const f=await fixture();f.history.pop();
  f.timers.get(watchdog)!.active=false;
  await expect(f.observe()).rejects.toThrow(`timer-drift:${watchdog}`);
  expect(f.writes).toEqual([]);
});

it('rejects a static timer instead of reporting it as disabled',async()=>{
  const f=await fixture(false,false);
  f.overrides.set(watchdog,{unitFileState:'static'});
  await expect(f.observe()).rejects.toThrow(`timer-drift:${watchdog}`);
  expect(f.writes).toEqual([]);
});

it('holds a lying stop before the supervisor stops, then reconciles the durable timer intent',async()=>{
  const f=await fixture();f.state.ignore=`stop ${watchdog}`;
  expect((await f.attempt()).check).toMatchObject({ok:false,reason:`timer-drift:${watchdog}`});
  expect(f.state.pid).toBe(22);
  f.state.ignore='';
  const result=await f.attempt();
  expect(result.check.ok).toBe(true);
  expect(f.writes.filter(w=>w===`disable ${watchdog}`)).toHaveLength(1);
  expect((await f.restore(result.journal!)).ok).toBe(true);
});

it('does not replay a stopped timer after losing its reply and holds if a target queues',async()=>{
  const f=await fixture();f.state.lose=`stop ${autostart}`;
  expect((await f.attempt()).check).toMatchObject({ok:false,reason:`timer-drift:${autostart}`});
  const result=await f.attempt();
  expect(result.check.ok).toBe(true);
  expect(f.writes.filter(w=>w===`stop ${autostart}`)).toHaveLength(1);
  f.state.queued='fixture-watchdog.service';
  expect(await f.check(result.journal!)).toMatchObject({ok:false,reason:`timer-drift:${watchdog}`});
});

it('requires both the systemd listing and the receipt for each timer',async()=>{
  const f=await fixture(),result=await f.attempt();
  expect(result.check.ok).toBe(true);
  f.listed.splice(f.listed.indexOf(watchdog),1);
  expect(await f.check(result.journal!)).toMatchObject({ok:false,reason:`timer-drift:${watchdog}`});
  f.listed.push(watchdog);
  f.removeReceipt(autostart);
  expect(await f.check(result.journal!,'e')).toMatchObject({ok:false,reason:`timer-drift:${autostart}`});
});

it('holds by name when the timer definition changes before a write',async()=>{
  const f=await fixture();
  writeFileSync(join(f.root,'replacement'),'changed',{mode:0o600});
  renameSync(join(f.root,'replacement'),join(f.directory,watchdog));
  expect((await f.attempt()).check).toMatchObject({ok:false,reason:`timer-drift:${watchdog}`});
  expect(f.writes).toEqual([]);
});

it('does not infer a timer intent from drift before inhibition',async()=>{
  const f=await fixture();f.timers.get(watchdog)!.active=false;
  expect((await f.attempt()).check).toMatchObject({ok:false,reason:`timer-drift:${watchdog}`});
  expect(f.writes).toEqual([]);
});

it('does not adopt an enable that lacks a finish intent',async()=>{
  const f=await fixture(),result=await f.attempt();
  f.state.ignore=`enable ${autostart}`;
  expect(await f.restore(result.journal!)).toMatchObject({ok:false,reason:`timer-drift:${autostart}`});
  f.setEnabled(watchdog,true);
  f.setEnabled(autostart,true);
  expect(await f.undo(result.journal!)).toMatchObject({ok:false,reason:`timer-drift:${watchdog}`});
  expect(f.writes).not.toContain(`start ${watchdog}`);
});

it('reconciles a lost enable reply only under its finish intent',async()=>{
  const f=await fixture(),result=await f.attempt();
  f.state.lose=`enable ${autostart}`;
  expect(await f.restore(result.journal!)).toMatchObject({ok:false,reason:`timer-drift:${autostart}`});
  expect((await f.undo(result.journal!)).ok).toBe(true);
  expect(f.writes.filter(w=>w===`enable ${autostart}`)).toHaveLength(1);
  expect(f.timers.get(autostart)).toEqual({enabled:true,active:true});
});

it('cannot finish an interrupted inhibit after the apply latch',async()=>{
  const f=await fixture();f.state.lose=`disable ${watchdog}`;
  expect((await f.attempt()).check.ok).toBe(false);
  f.state.latched=true;
  const before=[...f.writes];
  expect((await f.attempt()).check.ok).toBe(false);
  expect(f.writes).toEqual(before);
});

it('refuses manager recovery after the apply latch',async()=>{
  const f=await fixture();f.state.lose=`stop ${supervisor}`;
  expect((await f.attempt()).check.ok).toBe(false);
  expect(f.state.pid).toBe(0);
  f.state.latched=true;
  await expect(f.recover()).rejects.toThrow('manager-recovery-after-latch');
  expect(f.state.pid).toBe(0);
  expect([...f.timers.values()]).toEqual([{active:false,enabled:false},{active:false,enabled:false}]);
});

it('keeps both timers off during pre-latch manager recovery',async()=>{
  const f=await fixture();f.state.lose=`stop ${supervisor}`;
  expect((await f.attempt()).check.ok).toBe(false);
  f.timers.get(watchdog)!.active=true;
  await expect(f.recover()).rejects.toThrow(`timer-drift:${watchdog}`);
  expect(f.state.pid).toBe(0);
  f.timers.get(watchdog)!.active=false;
  expect(await f.recover()).toMatchObject({name:'manager-recovery.json'});
  expect(f.state.pid).toBe(23);
  expect([...f.timers.values()]).toEqual([{active:false,enabled:false},{active:false,enabled:false}]);
});

it('names the timer that rearmed before pause or failed to start on restore',async()=>{
  const f=await fixture(),result=await f.attempt();
  expect(result.check.ok).toBe(true);
  f.timers.get(watchdog)!.active=true;
  expect(await f.check(result.journal!)).toMatchObject({ok:false,reason:`timer-drift:${watchdog}`});
  f.timers.get(watchdog)!.active=false;f.state.ignore=`start ${autostart}`;
  expect(await f.restore(result.journal!)).toMatchObject({ok:false,reason:`timer-drift:${autostart}`});
});
