import { piSessionId } from "./deploy-session-fixture";
import {nativeClosureRelPaths} from '../deploy-v14-native-closure';
import {nativeFixture,writeNativeFixture} from './deploy-native-fixture';
import {canonicalJson} from '../deploy-wire';
import * as manager from '../maintenance-jobs';
import * as owner from '../deploy-owner';
import * as inhibit from '../deploy-inhibit';
import * as hc from '@spider/herdr/client/hc';
import * as parse from '@spider/herdr/client/parse';
import * as identity from '../local-identity';
import * as config from '../host-config';
import {expect,it,vi} from 'vitest';
import {existsSync,mkdirSync,writeFileSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {main} from '../cli';
import {parseDeployPolicy} from '../deploy-ledger-policy';
import * as native from '../deploy-policy-observe';
import {checkRestarters} from '../deploy-restarter-policy';
import {checkTriggerSupport} from '../deploy-site-triggers';
import {idleRestarters} from './deploy-restarter-fixture';

const id='00000000-0000-4000-8000-000000000002';
const timer={id:'daily.timer',owner:501,definitionSha256:'a'.repeat(64),action:'inhibit' as const};
it('refuses an unlisted, missing or changed trigger before an effect',()=>{
  const expected=idleRestarters(),observed=idleRestarters();
  observed.channels.timer.push(timer);
  expect(()=>checkRestarters(expected,observed)).toThrow('snapshot-restarters');
  expect(()=>checkRestarters(observed,expected)).toThrow('snapshot-restarters');
  expected.channels.timer.push({...timer,definitionSha256:'b'.repeat(64)});
  expect(()=>checkRestarters(expected,observed)).toThrow('snapshot-restarters');
  expected.channels.timer[0]=timer;
  expect(()=>checkRestarters(expected,observed)).not.toThrow();
});

it('round-trips the reviewed single-machine draft and cannot replace an output',async({onTestFinished})=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'draft-'))),file=join(dir,'draft.json');
  onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  const restarters=idleRestarters();restarters.channels.timer.push(timer);
  const section={platform:'linux' as const,arch:'x64' as const,native:nativeFixture(),nodePath:'/node',reserveBytes:1024,roots:{approved:[dir],transcripts:[],formerWriters:[],state:[]},restarters,
    managers:[{id:'daily.timer',owner:501,kind:'systemd' as const,route:{coreId:'test',socket:join(dir,'socket')}}]};
  const observe=vi.spyOn(native,'observeDraft').mockResolvedValue(section);
  onTestFinished(()=>observe.mockRestore());
  const out=vi.fn(),err=vi.fn(),args=['roam','deploy-policy','draft','--machine',id,'--out'];
  expect(await main([...args,'relative'],{out,err})).toBe(2);
  for(const flags of [
    ['--restarter-unit','../bad.timer'],['--restarter-unit','bad'],['--restarter-unit','bad*.timer'],
    ['--restarter-unit','-bad.timer'],['--restarter-unit','bad\\x2dtimer.timer'],['--restarter-unit'],
    ['--restarter-unit','a.timer','--restarter-unit','a.timer'],
  ]) expect(await main([...args,file,...flags],{out,err}),JSON.stringify(flags)).toBe(2);
  expect(observe).not.toHaveBeenCalled();
  expect(await main([...args,file],{out,err})).toBe(0);
  const bytes=readFileSync(file);
  expect(statSync(file).mode&0o777).toBe(0o600);
  expect(parseDeployPolicy(bytes)).toEqual({v:2,machines:{[id]:section}});
  const missing=JSON.parse(bytes.toString());delete missing.machines[id].native;
  expect(()=>parseDeployPolicy(Buffer.from(canonicalJson(missing)))).toThrow('reserve-invalid');
  expect(JSON.parse(out.mock.calls[0][0])).toEqual(section);
  expect(await main([...args,file],{out,err})).toBe(1);
  expect(readFileSync(file)).toEqual(bytes);
});

it('projects all twelve channels from manager, core, shell and cron evidence without publishing command text',()=>{
  const definition='a'.repeat(64);
  const restarters=native.restarterInventory(501,{
    units:['spider-roam-supervisor-v0.service','daily.timer','daily.service','spider-router.service','spider-watchdog.service','com.spider.backup'].map(id=>({id,sha:definition})),
    cron:[definition],shells:[{id:'shell-zprofile',sha:definition}],
    panes:[{address:'t1',session:piSessionId(),createdAt:10,pid:42,birth:'test-birth',keep:true}],
  });
  expect(Object.keys(restarters.channels).sort()).toEqual(['cron','keep','login','recovery','resume','retry','router','shell','side','target','timer','watchdog']);
  // Keep and recovery pins cover a pane's saved resume record, so it has no pin of its own.
  expect(restarters.channels.resume).toEqual([]);
  const leave=['side'];
  for(const [channel,pins] of Object.entries(restarters.channels))if(channel!=='resume')expect(pins).toEqual([{id:expect.any(String),owner:501,definitionSha256:expect.stringMatching(/^[0-9a-f]{64}$/),action:leave.includes(channel)?'leave':'inhibit'}]);
  expect(()=>checkTriggerSupport(restarters,'linux')).toThrow('unsupported-restarter:target:daily.service');
  for(const channel of ['cron','router','target','watchdog'] as const)restarters.channels[channel]=[];
  expect(()=>checkTriggerSupport(restarters,'linux')).not.toThrow();
});

it('drafts from native definition bytes, private terminal evidence and bounded read-only commands',async({onTestFinished})=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'draft-'))),agentDirectory=join(root,'agent');
  onTestFinished(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true});});
  vi.stubEnv('SPIDER_GLOBAL_ROOT',root);
  mkdirSync(join(agentDirectory,'extensions'),{recursive:true,mode:0o700});
  mkdirSync(join(agentDirectory,'sessions'));
  const tree=join(root,'spider-releases','a'.repeat(64),'node_modules/@guru-irl/spider');
  mkdirSync(join(root,'roam'),{mode:0o700});
  mkdirSync(join(tree,'dist/roam'),{recursive:true,mode:0o700});
  writeFileSync(join(root,'roam/active-release.json'),JSON.stringify(tree),{mode:0o600});
  writeFileSync(join(tree,'package.json'),JSON.stringify({name:'@guru-irl/spider',version:'1.2.3'}),{mode:0o600});
  writeFileSync(join(tree,'dist/roam/cli.mjs'),'cli',{mode:0o600});
  writeFileSync(join(tree,'dist/extension.js'),'extension',{mode:0o600});
  const nativePolicy=writeNativeFixture(tree,nativeClosureRelPaths('linux',process.arch));
  const label='spider-roam-supervisor-v0.service',file=join(root,'draft.json');
  const explicit=['fixture-autostart.timer','fixture-watchdog.timer'];
  for(const unit of [label,...explicit]) writeFileSync(join(root,unit),'[Service]\nRestart=on-failure\n',{mode:0o600});
  writeFileSync(join(root,'.profile'),'# startup\n',{mode:0o600});
  writeFileSync(join(root,'terminals.json'),'{"terminals":{}}',{mode:0o600});
  writeFileSync(join(agentDirectory,'extensions/spider.ts'),'// shim',{mode:0o600});
  vi.spyOn(identity,'readLocalRoamIdentity').mockReturnValue({machineId:id,role:'box'} as ReturnType<typeof identity.readLocalRoamIdentity>);
  vi.spyOn(config,'loadHerdrConfig').mockReturnValue({agentDirectory,core:{binary:'/hc'}} as ReturnType<typeof config.loadHerdrConfig>);
  vi.spyOn(owner,'deployEnv').mockReturnValue({HOME:root});
  vi.spyOn(parse,'selectedSocket').mockReturnValue(join(root,'core.sock'));
  vi.spyOn(hc,'observeCoreIdentity').mockResolvedValue({coreId:'test'} as Awaited<ReturnType<typeof hc.observeCoreIdentity>>);
  vi.spyOn(inhibit,'proveCoreDirectory').mockResolvedValue(root);
  vi.spyOn(inhibit,'pinnedPanes').mockReturnValue({async roster(){return [];},async snapshot(){return [];},async setKeep(){throw Error('write');},async sync(){throw Error('write');}});
  const commands:string[][]=[];
  vi.spyOn(manager,'createDeployManagerPorts').mockReturnValue({platform:'linux',directory:root,uid:process.getuid!(),async run(argv,stdin,timeout){
    if(stdin || !timeout || timeout>15000)throw Error('unbounded');
    commands.push([...argv]);
    const unit=argv[3];
    const output=argv[0]==='/usr/bin/crontab'?'* * * * * some-task\n':argv[2]==='show'?
      `Id=${unit}\nLoadState=loaded\nActiveState=inactive\nMainPID=0\nFragmentPath=${join(root,unit)}\nUnitFileState=${unit===label?'disabled':'enabled'}\n`:
      [label,...explicit,'unrelated-awake.timer'].map(name=>`${name} enabled`).join('\n')+'\n';
    return {code:0,stdout:Buffer.from(output),stderr:Buffer.alloc(0)};
  }});
  vi.spyOn(manager,'createManagerJobs').mockReturnValue({observeJobs:async()=>[{label}]} as unknown as ReturnType<typeof manager.createManagerJobs>);
  const out=vi.fn(),err=vi.fn();
  expect(await main(['roam','deploy-policy','draft','--machine',id,'--out',file,
    '--restarter-unit',explicit[0],'--restarter-unit',explicit[1]],{out,err}),JSON.stringify(err.mock.calls)).toBe(0);
  const section=parseDeployPolicy(readFileSync(file)).machines[id];
  expect(section.legacy).toMatchObject({version:'1.2.3',nodeVersion:process.version});
  expect(section.native).toEqual(nativePolicy);
  expect(section.native.files.some(row=>row.relPath.endsWith('better_sqlite3.node'))).toBe(true);
  expect(section.native.files.some(row=>row.relPath.endsWith('vec0.so'))).toBe(true);
  expect(JSON.parse(out.mock.calls[0][0]).native).toEqual(nativePolicy);
  expect(section.roots.approved).toEqual([root,agentDirectory]);
  expect(section.restarters.channels.login[0].id).toBe(label);
  expect(section.managers.map(manager=>manager.id).sort()).toEqual([label,...explicit].sort());
  expect(section.restarters.channels.timer.map(pin=>[pin.id,pin.action])).toEqual(explicit.map(unit=>[unit,'inhibit']));
  expect(commands.filter(argv=>argv[2]==='show').map(argv=>argv[3])).not.toContain('unrelated-awake.timer');
  expect(section.restarters.channels.shell[0].id).toBe('shell-profile');
  expect(section.restarters.channels.cron).toHaveLength(1);
  expect(out.mock.calls[0][0]).not.toContain('some-task');
  expect(commands.map(argv=>argv[2]??argv[1])).toEqual(['list-unit-files','list-units','show','show','show','list-unit-files','list-units','show','show','show','-l']);
  const missing=join(root,'missing-unit.json');
  expect(await main(['roam','deploy-policy','draft','--machine',id,'--out',missing,'--restarter-unit','not-listed.timer'],{out,err})).toBe(1);
  expect(existsSync(missing)).toBe(false);
});

it('requires both an explicit leave action and a disabled baseline for the hub exception',()=>{
  const service={id:'com.spider.roam.hub-v0',kind:'launchd',owner:501,route:{coreId:'test',socket:'/fixture/core.sock'}};
  const parse=(fields:object)=>parseDeployPolicy(Buffer.from(canonicalJson({v:2,machines:{[id]:{
    managers:[{...service,...fields}],platform:'darwin',arch:'arm64',native:nativeFixture(true),nodePath:'/node',reserveBytes:1,
    roots:{approved:['/fixture'],transcripts:[],state:[],formerWriters:[]},restarters:idleRestarters(),
  }}})));
  expect(parse({action:'leave',baseline:'disabled'}).machines[id].managers[0]).toMatchObject({action:'leave',baseline:'disabled'});
  expect(()=>parse({action:'leave'})).toThrow('reserve-invalid');
  expect(()=>parse({action:'leave',baseline:'enabled'})).toThrow('reserve-invalid');
  expect(()=>parse({baseline:'disabled'})).toThrow('reserve-invalid');
});
