import { piSessionId } from "./deploy-session-fixture";
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {beginPause,readPause} from '../maintenance';
import {savePause} from '../maintenance-cli';
import {restrictedService,restrictedResume} from '../deploy-restricted-service';
import * as evidence from '../deploy-ledger-site-evidence';
import * as managers from '../maintenance-jobs';
import type {RetainedSite} from '../deploy-site-record';
import {canonicalJson,trialAction,type Request} from '../deploy-wire';
import { expect, it, onTestFinished, vi } from 'vitest';
import { scratchDbPath } from '@spider/db-core/testutil';
import { terminalSwitches,coreStart,checkShellMappings } from '../deploy-site-triggers';
import { managerTransition } from '../deploy-manager-transition';
import { grantService,readAdmission,revokePermits,setAdmission } from '../deploy-admission';
import { createRestarterControl, type InhibitionJournal, type PinnedCoreRoute } from '../deploy-inhibit';
import { ledgerSources, type LedgerSources, type LedgerTrigger } from '../deploy-ledger-managers';
import { checkLedgerInhibition, inhibitLedger, ledgerRestarterPorts, undoLedgerInhibition } from '../deploy-ledger-restarters';
import type { ManagerCommandPorts } from '../maintenance-jobs';
import {artifactPath, type Stage } from '../deploy-wire';
import { deployFakes } from './deploy-fakes';

const run = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const session = piSessionId(), nonce = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const supervisor = 'spider-roam-supervisor-v0.service';
const terminals = { t1: 't2' };

import { hubServiceLabel } from '../launchd';
async function fixture(options: { paused?:boolean; armed?:boolean; running?: boolean; cold?: boolean; shell?: boolean; mac?: boolean; disabled?:boolean;leave?:boolean;linuxEnabled?:boolean;replacement?:boolean } = {}) {
  const root = mkdtempSync(join(dirname(scratchDbPath('ledger-restarts')), 'ledger-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  writeFileSync(join(root, 'roam', 'config.json'), '{}', { mode: 0o600 });

  function at(key: string): Stage['manifest']['from'] {
    const action = key.repeat(64);
    mkdirSync(join(site.runDir, run, action, 'act'), { recursive: true, mode: 0o700 });
    return { run, action, slot: 'act' };
  }
  const route: PinnedCoreRoute = { socket: join(root, 'core.sock'), coreId: 'first' };
  const state = { successor:'',priorDefinition:'',startedAt:1234000,createdAt:10,keep: !options.cold, login: !!options.linuxEnabled || !!options.mac && !options.disabled, stuck:false, orphan:false, lostAfter:'', birth:'22', pid:22, queued: false, shell: !!options.shell, crash: false,
    active: !!options.running, core: 'first', boot: 'boot', lost: false, replacement: false, authorized: true,
    coverage: true, dispatched: false, retry: false, resume: false, cron: false, missing: false, job: '', ignored: false, extra: false, extraCron: false, targetJob: '', finished:false, armed:!!options.armed, timerActive: !!options.armed };
  const changes: string[] = [];
  const hub = hubServiceLabel(root,'v0');
  const path = join(root, options.mac ? `${hub}.plist` : supervisor);
  const text = options.mac ? `<key>Label</key><string>${hub}</string><key>RunAtLoad</key><true/><key>KeepAlive</key><true/>` : '[Service]\nRestart=always\n';
  const definition = createHash('sha256').update(text).digest('hex');
  writeFileSync(path, text, { mode: 0o600 });
  const reply = (stdout: string) => ({ code: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) });
  const manager: ManagerCommandPorts = { platform: options.mac ? 'darwin' : 'linux', directory: root, uid: process.getuid!(),
    async run(argv) {
      if (argv[0] === '/usr/bin/crontab' && argv[1] === '-l') return reply(state.extraCron ? '0 * * * * unclassified' : '');
      if (argv[1] === 'list') return reply('PID Status Label\n- 0 alert');
      if (argv[2] === 'list-unit-files' || argv[2] === 'list-units') {
        if(options.replacement)return reply('alert disabled');
        return reply(`start.timer disabled\nstart.service disabled\nalert disabled${state.extra ? '\nother.timer enabled' : ''}`);
      }
      if (argv[2] === 'show' && argv[3] !== supervisor) {
        const timer = argv[3] === 'start.timer';
        return reply([`Id=${argv[3]}`, `ActiveState=${timer && state.timerActive ? 'active' : 'inactive'}`,
          `Job=${timer ? '' : state.targetJob}`, `UnitFileState=${timer && state.armed ? 'enabled' : 'disabled'}`, 'LoadState=loaded', `FragmentPath=${path}`,
          'DropInPaths=', 'NeedDaemonReload=no', timer ? 'Triggers=start.service' : 'MainPID=0'].join('\n'));
      }
      if (argv[2] === 'show') return reply([`Id=${supervisor}`, `ActiveState=${state.active ? 'active' : 'inactive'}`,
        `Job=${state.job}`, `UnitFileState=${state.login ? 'enabled' : 'disabled'}`, 'LoadState=loaded', `FragmentPath=${path}`,
        'DropInPaths=', 'NeedDaemonReload=no', `MainPID=${state.active ? 22 : 0}`].join('\n'));
      if (argv[1] === 'print-disabled') return reply(`disabled services = {\n"${hub}" => ${state.login ? 'enabled' : 'disabled'}\n}`);
      if (argv[1] === 'print') return state.active ? reply(`${argv[2]} = {\n\tpath = ${path}\n\tstate = running\n\tpid = ${state.pid}\n}`)
        : { ...reply(''), code: 113, stderr: Buffer.from(`Could not find service "${hub}" in domain for user gui: ${manager.uid}`) };
      changes.push(argv.join(' '));
      if (argv[1] === 'disable' || argv[2]==='disable') state.login = false;
      else if (argv[1] === 'enable') state.login = true;
      else if (argv[2] === 'stop' || argv[1] === 'bootout') state.active = state.stuck;
      else throw Error('unexpected manager action');
      if(state.lostAfter===argv[1]) throw Error('lost reply');
      return reply('');
    } };
  const original = { address: 't1', createdAt: 10, pid: 7, birth: 'seven' };
  const source: LedgerSources = { route, manager,serviceBaseline:options.mac && !options.leave || options.linuxEnabled?'enabled':'disabled',
    async verifyStopped(){if(state.active || state.orphan)throw Error('writer still running');},
    async observe(site, run) {
      const idle = { definition, queued: false, active: false, persistent: true, enabled: false };
      const triggers: LedgerTrigger[] = [
        { ...idle, channel: 'keep', label: 't1', original, session, enabled: state.keep, authorized: state.authorized,
          finished: state.finished, holder: state.lost ? null : state.replacement ? { address: 't2', createdAt: 20, pid: 8, birth: 'eight' } : {...original,createdAt:state.createdAt} },
        { ...idle, channel: 'shell', label: 'hook', enabled: state.shell },
        { ...idle, channel: 'timer', label: 'start.timer', target: 'start.service', enabled:state.armed, queued: state.queued },
        { ...idle, channel: 'target', label: 'start.service', active: state.dispatched },
        { ...idle, channel: 'retry', label: 'internal', enabled: state.retry },
        { ...idle, channel: 'resume', label: 'report', enabled: state.resume },
        { ...idle, channel: 'cron', label: 'task', enabled: state.cron },
        { channel: 'watchdog', label: 'alert', definition, unrelated: definition },
      ];
      if(options.mac || options.replacement)triggers.splice(2,2);
      if(options.replacement){
        triggers.push({channel:'login',label:supervisor,linked:'service',definition:state.priorDefinition||definition});
      }

      return { machine: site.machine, run, boot: state.boot, epoch:{pid:17,birth:'linux:400',startedAt:state.startedAt}, core: { ...route, coreId: state.core },
        owner: options.mac ? { label: `com.spider.deploy.${run}`, pid: 45, birth: 'owner' } : null,
        coverage: { login: true, retry: true, timer: true, target: true, router: true, watchdog: true,
          shell: true, recovery: true, resume: true, cron: true, side: state.coverage, keep: true },
        service: { original: options.running ? { pid: 22, birth: '22' } : null, definition:state.successor||definition,...(state.priorDefinition?{priorDefinition:state.priorDefinition}:{}), pid: state.active ? state.pid : null, birth: state.active ? state.birth : null, authorized: state.authorized },
        expected: triggers.map(t => ({ channel: t.channel, label: t.label, definition: t.definition,
          ...('unrelated' in t ? { unrelated: t.unrelated } : { owned: true as const }) })),
        triggers: state.missing ? triggers.slice(1) : triggers };
    },
    async setKeep(_frame, pane, enabled) {
      changes.push(`${pane.holder?.address}:${enabled}`);
      if (!state.ignored) state.keep = enabled;
      if (state.crash && !enabled) throw Error('lost');
    },
    async setTrigger(_frame, trigger, enabled) {
      changes.push(`${trigger.label}:${enabled}`);
      if(trigger.channel==='timer'){state.timerActive=state.armed=enabled;return;}
      if (trigger.channel !== 'shell') throw Error('wrong trigger');
      state.shell = enabled;
    },
  };
  const site = { ...deployFakes().site, role: options.mac ? 'hub' as const : 'box' as const, root, runDir: join(root, 'runs'), [ledgerSources]: source };
  const api = createRestarterControl(ledgerRestarterPorts(site, route, manager));
  const from = at('a');
  const { name, sha256, bytes } = await api.restarters(site, from, 'migration');
  const prior = { artifact: { name, sha256, bytes }, from };
  if(options.paused)await beginPause(root,run);
  await setAdmission(root, run, 'closed');
  const pause=at('b');
  const file=(name:string)=>artifactPath(site,run,pause.action,pause.slot,name);
  const attempt = () => inhibitLedger(site, prior, route, pause);
  async function inhibit() {
    const result = await attempt();
    if (!result.journal) throw Error('missing intent');
    return { check: result.check, journal: result.journal };
  }
  const check = (journal: InhibitionJournal, key = 'c') => checkLedgerInhibition(site, prior, journal, route, at(key));
  const restore = (journal: InhibitionJournal, key: string, verified = true, map:Record<string,string> = terminals) =>
    undoLedgerInhibition(site, prior, journal, verified, map, at(key));
  const restoreService=async(grant:boolean)=>{
    await setAdmission(root,run,'services');
    const a=await readAdmission(root);if(a.state!=='valid')throw Error('invalid');
    if(grant)await grantService(root,{run,generation:a.generation,label:hub,mode:'hub-v0',definitionSha256:definition});
    await managerTransition(site,prior,pause,a.generation).restore(async()=>{
      changes.push('start');state.active=true;state.pid=23;state.birth='successor';
    });
  };
  async function restricted(){
    await setAdmission(root,run,'services');
    const a=await readAdmission(root);if(a.state!=='valid')throw Error('invalid');
    await grantService(root,{run,generation:a.generation,label:hub,mode:'hub-v0',definitionSha256:definition});
    const grant={root:'d'.repeat(64),specSha256:'e'.repeat(64),install:'f'.repeat(64),revision:87,definitionSha256:definition};
    const reopen=()=>managerTransition(site,prior,pause,a.generation);
    const start=async()=>{changes.push('start');state.active=true;state.pid=23;state.birth='successor';};
    return {grant,reopen,start};
  }
  const verifyRestored=async()=>{
    const a=await readAdmission(root);if(a.state!=='valid')throw Error('invalid');
    managerTransition(site,prior,pause,a.generation).verifyRestored(state.pid,state.birth);
  };
  return { root, path, definition, site,prior,pause, restricted, readback:()=>JSON.parse(readFileSync(join(site.runDir,run,'c'.repeat(64),'act','inhibited.json'),'utf8')), state, changes, attempt, inhibit, check, restore, file,restoreService,verifyRestored };
}

it('disarms a waiting enabled timer before checking cold state',async()=>{
  const f=await fixture({armed:true});
  expect((await f.inhibit()).check.ok).toBe(true);
  expect(f.state.timerActive).toBe(false);
});
it('accepts a finished disabled terminal without a replacement',async()=>{
  const f=await fixture({cold:true}),{journal}=await f.inhibit();
  f.state.lost=true; f.state.finished=true;
  await setAdmission(f.root,run,'normal');
  expect((await f.restore(journal,'c',true,{})).ok).toBe(true);
});

it('login rearms a stopped supervisor', async () => {
  const f = await fixture({ running: true });
  const { check, journal } = await f.inhibit();
  expect(check.ok).toBe(true);
  expect(f.changes).toEqual(['t1:false', `/usr/bin/systemctl --user stop ${supervisor}`]);
  expect(f.state.active).toBe(false);
  expect((await f.check(journal)).ok).toBe(true);
  f.state.login = true;
  expect((await f.check(journal, 'd')).ok).toBe(false);
});

it('worker dies between disable and readback', async () => {
  const f = await fixture();
  f.state.crash = true;
  const { check, journal } = await f.inhibit();
  expect(check.ok).toBe(false);
  expect(f.state.keep).toBe(false);
  expect((await f.check(journal, 'f')).ok).toBe(false);
  expect((await f.restore(journal, 'c')).ok).toBe(false);
  await setAdmission(f.root, run, 'normal');
  f.state.replacement = true;
  expect((await f.restore(journal, 'd')).ok).toBe(true);
  expect((await f.restore(journal, 'e')).ok).toBe(true);
  expect(f.changes).toEqual(['t1:false', 't2:true']);
});

it('queued timer and shell resume survive keep off', async () => {
  const f = await fixture();
  const { journal } = await f.inhibit();
  expect(f.state.keep).toBe(false);
  f.state.queued = true;
  expect((await f.check(journal)).ok).toBe(false);
  f.state.queued = false;
  f.state.shell = true;
  expect((await f.check(journal, 'd')).ok).toBe(false);
});


it('requires persistent launchd exclusion even after bootout removes RunAtLoad and KeepAlive', async () => {
  const f = await fixture({ mac: true, running: true });
  const { check, journal } = await f.inhibit();
  expect(check.ok).toBe(true);
  expect(f.changes).toEqual(['t1:false', `/bin/launchctl disable gui/${process.getuid!()}/${hubServiceLabel(f.root,'v0')}`, `/bin/launchctl bootout gui/${process.getuid!()}/${hubServiceLabel(f.root,'v0')}`]);
  expect((await f.check(journal)).ok).toBe(true);
  f.state.login = true;
  expect((await f.check(journal, 'd')).ok).toBe(false);
});

it('never starts a stopped service during undo, even if it used to be active', async () => {
  const f = await fixture({ running: true, cold: true });
  const { journal } = await f.inhibit();
  await setAdmission(f.root, run, 'normal');
  f.state.replacement = true;
  expect((await f.restore(journal, 'c')).ok).toBe(false);
  f.state.active = true;
  f.state.authorized = false;
  expect((await f.restore(journal, 'd')).ok).toBe(false);
  f.state.authorized = true;
  expect((await f.restore(journal, 'e')).ok).toBe(true);
  expect(f.changes).toEqual([`/usr/bin/systemctl --user stop ${supervisor}`]);
});

it('keeps an already cold inventory bound to its generation', async () => {
  const f = await fixture({ cold: true });
  const { journal } = await f.inhibit();
  expect((await f.check(journal)).ok).toBe(true);
  await setAdmission(f.root, run, 'normal');
  await setAdmission(f.root, run, 'closed');
  expect((await f.check(journal, 'd')).ok).toBe(false);
  expect(f.changes).toEqual([]);
});

it('holds before any mutation on an unproved source, live dispatch or lost holder', async () => {
  for (const drift of [{ coverage: false }, { missing: true }, { lost: true }, { cron: true }, { dispatched: true },
    { retry: true }, { core: 'second' }, { boot: 'reboot' }, { login: true }, { job: '3' }]) {
    const f = await fixture();
    Object.assign(f.state, drift);
    expect((await f.attempt()).check.ok, JSON.stringify(drift)).toBe(false);
    expect(f.changes).toEqual([]);
  }
});

it('holds on a successful command without persistent readback', async () => {
  const f = await fixture();
  f.state.ignored = true;
  const { check, journal } = await f.inhibit();
  expect(check.ok).toBe(false);
  expect((await f.check(journal)).ok).toBe(false);
  expect(f.state.keep).toBe(true);
});

it('checks resume, core, generation and terminal authorization on fresh observations', async () => {
  const f = await fixture({ shell: true });
  const { check, journal } = await f.inhibit();
  expect(check.ok).toBe(true);
  expect(f.state.shell).toBe(false);
  f.state.resume = true;
  expect((await f.check(journal)).ok).toBe(false);
  f.state.resume = false;
  f.state.core = 'new';
  expect((await f.check(journal, 'd')).ok).toBe(false);
  f.state.core = 'first';
  await setAdmission(f.root, run, 'normal');
  f.state.replacement = true;
  expect((await f.restore(journal, 'e', false)).ok).toBe(false);
  expect((await f.restore(journal, 'f', true, { t1: 't3' })).ok).toBe(false);
  f.state.authorized = false;
  expect((await f.restore(journal, '1')).ok).toBe(false);
  expect(f.changes).toEqual(['t1:false', 'hook:false']);
  f.state.authorized = true;
  expect((await f.restore(journal, '2')).ok).toBe(true);
  expect(f.changes).toEqual(['t1:false', 'hook:false', 't2:true', 'hook:true']);
});

it('does not restore an unrelated switch changed after a partial journal', async () => {
  const f = await fixture({ shell: true });
  f.state.crash = true;
  const { journal } = await f.inhibit();
  expect(f.state.shell).toBe(true);
  f.state.shell = false;
  await setAdmission(f.root, run, 'normal');
  f.state.replacement = true;
  expect((await f.restore(journal, 'c')).ok).toBe(false);
  expect(f.state.shell).toBe(false);
  expect(f.changes).not.toContain('hook:true');
});

it('reconciles live manager jobs and cron with the independent inventory', async () => {
  const f = await fixture();
  const { journal } = await f.inhibit();
  f.state.extra = true;
  expect((await f.check(journal)).ok).toBe(false);
  f.state.extra = false;
  f.state.extraCron = true;
  expect((await f.check(journal, 'd')).ok).toBe(false);
  f.state.extraCron = false;
  f.state.targetJob = '5';
  expect((await f.check(journal, 'e')).ok).toBe(false);
  f.state.targetJob = '';
  f.state.timerActive = true;
  expect((await f.check(journal, 'f')).ok).toBe(false);
  expect(f.changes).toEqual(['t1:false']);
});

it('holds a hub disabled before enrollment without an approved disabled baseline',async()=>{
  await expect(fixture({mac:true,running:true,disabled:true})).rejects.toThrow();
});
it('binds the manager receipt to a disabled and stopped hub and refuses missing evidence',async()=>{
  const f=await fixture({mac:true,running:true});
  expect(f.changes).toEqual([]);
  const {check,journal}=await f.inhibit();expect(check.ok).toBe(true);
  expect(JSON.parse(readFileSync(f.file('manager-intent.json'),'utf8'))).toMatchObject({id:hubServiceLabel(f.root,'v0'),baseline:'enabled',pid:22,birth:'22'});
  expect(JSON.parse(readFileSync(f.file('manager-receipt.json'),'utf8'))).toMatchObject({enabled:false,running:false});
  expect((await f.check(journal)).ok).toBe(true);
  unlinkSync(f.file('manager-receipt.json'));
  expect((await f.check(journal,'d')).ok).toBe(false);
});
it('does not issue a receipt while a disabled manager is still running',async()=>{
  const f=await fixture({mac:true,running:true});f.state.stuck=true;
  expect((await f.attempt()).check.ok).toBe(false);
  expect(f.state.login).toBe(false);expect(f.state.active).toBe(true);
  expect(()=>readFileSync(f.file('manager-receipt.json'))).toThrow();
});
it.each(['disable','bootout'])('reconciles a lost %s reply without repeating the effect',async lost=>{
  const f=await fixture({mac:true,running:true});f.state.lostAfter=lost;
  expect((await f.attempt()).check.ok).toBe(false);
  expect(()=>readFileSync(f.file('manager-receipt.json'))).toThrow();
  f.state.lostAfter='';const {journal,check}=await f.inhibit();expect(check.ok).toBe(true);
  expect((await f.check(journal)).ok).toBe(true);
  expect(f.changes.map(row=>row.split(' ')[1]??row)).toEqual(['t1:false','disable','bootout']);
});
it('holds a replacement PID birth after the manager disable',async()=>{
  const f=await fixture({mac:true,running:true});f.state.lostAfter='disable';
  expect((await f.attempt()).check.ok).toBe(false);
  f.state.birth='other';f.state.lostAfter='';expect((await f.attempt()).check.ok).toBe(false);
  expect(f.changes.every(row=>!row.includes('bootout'))).toBe(true);
});

it('restores only its own disable under a service permit and starts once',async()=>{
  const f=await fixture({mac:true,running:true});await f.inhibit();
  await expect(f.restoreService(false)).rejects.toThrow();
  expect(f.state.login).toBe(false);
  await f.restoreService(true);await f.restoreService(true);
  expect(f.state.login && f.state.active).toBe(true);
  expect(f.changes.map(row=>row.split(' ')[1]??row)).toEqual(['t1:false','disable','bootout','enable','start']);
});
it('does not restore a missing manager receipt',async()=>{
  const f=await fixture({mac:true,running:true});await f.inhibit();unlinkSync(f.file('manager-receipt.json'));
  await expect(f.restoreService(true)).rejects.toThrow();
  expect(f.state.login || f.state.active).toBe(false);
});

it('does not mutate an explicitly disabled, stopped manager',async()=>{
  const f=await fixture({mac:true,leave:true,disabled:true,cold:true});
  const {journal,check}=await f.inhibit();expect(check.ok).toBe(true);
  expect((await f.check(journal)).ok).toBe(true);
  expect(f.changes).toEqual([]);
});
it('disables an enabled systemd service without masking it',async()=>{
  const f=await fixture({linuxEnabled:true,running:true,cold:true});
  const {journal,check}=await f.inhibit();expect(check.ok).toBe(true);
  expect((await f.check(journal)).ok).toBe(true);
  expect(f.changes).toEqual(['disable','stop'].map(verb=>`/usr/bin/systemctl --user ${verb} ${supervisor}`));
});
it('does not retry a stop that returned with the same writer still alive',async()=>{
  const f=await fixture({mac:true,running:true});f.state.stuck=true;
  expect((await f.attempt()).check.ok).toBe(false);f.state.stuck=false;
  expect((await f.attempt()).check.ok).toBe(false);
  expect(f.changes.filter(c=>c.includes('bootout'))).toHaveLength(1);
});

it('holds a detached original writer even when the manager reports no PID',async()=>{
  const f=await fixture({mac:true,running:true});f.state.orphan=true;
  expect((await f.attempt()).check.ok).toBe(false);
  expect(f.state.login || f.state.active).toBe(false);
  expect(()=>readFileSync(f.file('manager-receipt.json'))).toThrow();
});

it('binds the resumed service to its exact new birth after the start permit is retired',async()=>{
  const f=await fixture({mac:true,running:true});await f.inhibit();await f.restoreService(true);
  await revokePermits(f.root,run);await setAdmission(f.root,run,'normal');
  await f.verifyRestored();f.state.birth='reused';
  await expect(f.verifyRestored()).rejects.toThrow('manager-transition');
});

it('binds proof A to the core start and the verified keep-off set, even when already off',async()=>{
  for(const cold of [false,true]){
    const f=await fixture({cold}),{journal}=await f.inhibit();
    expect((await f.check(journal)).ok).toBe(true);
    expect(f.readback()).toMatchObject({core:{id:'first',epoch:{pid:17,birth:'linux:400',startedAt:1234000}},keepOffSha256:expect.stringMatching(/^[0-9a-f]{64}$/)});
    f.state.startedAt++;
    expect(await f.check(journal,'d')).toMatchObject({ok:false,reason:'herdr-core-restarted'});
    await setAdmission(f.root,run,'normal');
    expect(await f.restore(journal,'e',true,{})).toMatchObject({ok:false,reason:'herdr-core-restarted'});
    expect(f.state.keep).toBe(false);
  }
});

it('refuses created_ms drift by name without touching the replacement terminal',async()=>{
  const f=await fixture();f.state.createdAt++;
  expect((await f.attempt()).check).toMatchObject({ok:false,reason:'terminal-drift'});
  expect(f.changes).toEqual([]);
});

it('restores an interrupted keep write on a surviving terminal exactly once without a stop receipt',async()=>{
  const f=await fixture();f.state.crash=true;
  const {journal,check}=await f.inhibit();
  expect(check.ok).toBe(false);expect(f.state.keep).toBe(false);
  await setAdmission(f.root,run,'normal');
  for(const key of ['d','e'])expect((await f.restore(journal,key,true,{})).ok).toBe(true);
  expect(f.changes).toEqual(['t1:false','t1:true']);
});

it('synchronizes native keep changes, survives a partial stop, and rejects reuse or a changed core',async()=>{
  const epoch={pid:24,birth:'linux:500',startedAt:1700000005000};
  const original={address:'t1',pid:27,birth:'linux:30',createdAt:70};
  const live={...original,ownerPid:27,ownerBirth:original.birth,session};
  const view={...original,live:true,holder:true,keep:true};
  const effects:string[]=[];
  const switches=terminalSwitches({roster:async()=>view.live?[live]:[],snapshot:async()=>[{...view}],
    async setKeep(address,keep,binding){expect(binding).toEqual(live);effects.push(`${address}:${keep}`);view.keep=keep;},
    async sync(address,created,keep){effects.push(`sync:${address}:${created}:${keep}`);}},async()=>({...epoch}));
  const saved={...epoch},pane={original,session};
  await switches.set(saved,pane,false);
  expect(effects).toEqual(['t1:false','sync:t1:70:false']);
  expect((await switches.read(saved,[pane]))[0]).toMatchObject({enabled:false,finished:false});
  view.live=view.holder=false;
  expect((await switches.read(saved,[pane]))[0]).toMatchObject({enabled:false,finished:true,holder:null});
  await expect(switches.set(saved,pane,true)).rejects.toThrow('terminal-drift');
  view.live=view.holder=true;view.createdAt++;
  await expect(switches.set(saved,pane,true)).rejects.toThrow('terminal-drift');
  view.createdAt--;epoch.startedAt++;
  await expect(switches.set(saved,pane,true)).rejects.toThrow('herdr-core-restarted');
  expect(view.keep).toBe(false);
  epoch.startedAt--;await switches.set(saved,pane,true);
  expect(effects.slice(-2)).toEqual(['t1:true','sync:t1:70:true']);
});

it('matches the resume-offer epoch on both platforms and rejects a mapping already eligible at pause',()=>{
  expect(coreStart('posix:Mon Dec 21 00:00:00 2026')).toBe(Date.UTC(2026,11,21));
  const startedAt=coreStart('linux:512',{boot:1700000000,hz:100});
  expect(startedAt).toBe(1700000005120);
  const mapping={recordedAt:startedAt+1000,coreStartedAt:startedAt};
  expect(()=>checkShellMappings(startedAt,[mapping])).not.toThrow();
  expect(()=>checkShellMappings(startedAt+2000,[mapping])).toThrow('herdr-core-restarted');
});

it('reopens the exact interrupted keep intent before completing inhibition for a pre-latch restore',async()=>{
  const f=await fixture({running:true});f.state.crash=true;
  const lost=await f.inhibit();expect(lost.check.ok).toBe(false);
  expect(f.state.active).toBe(true);expect(f.state.keep).toBe(false);
  const resumed=await f.attempt();
  expect(resumed.check.ok).toBe(true);
  expect(resumed.journal).toEqual(lost.journal);
  expect((await f.check(lost.journal)).ok).toBe(true);
  expect(f.changes).toEqual(['t1:false',`/usr/bin/systemctl --user stop ${supervisor}`]);
});

it.each(['lost intent','reused','restarted','changed switch'])('does not adopt a partial keep switch after %s',async fault=>{
  const f=await fixture({running:true});f.state.crash=true;
  const lost=await f.inhibit();expect(lost.check.ok).toBe(false);
  if(fault==='lost intent')unlinkSync(f.file('inhibit-1.json'));
  if(fault==='reused')f.state.createdAt++;
  if(fault==='restarted')f.state.startedAt++;
  if(fault==='changed switch')f.state.shell=true;
  expect((await f.attempt()).check.ok).toBe(false);
  expect(f.changes).toEqual(['t1:false']);
});

it('keeps a stopped original cold while restoring only the surviving pane after a partial stop',async()=>{
  const a={address:'t1',createdAt:10,pid:30,birth:'linux:10'},b={address:'t2',createdAt:11,pid:31,birth:'linux:11'};
  const c={address:'t3',createdAt:12,pid:32,birth:'linux:12'};
  const epoch={pid:5,birth:'linux:4',startedAt:7000};
  const bSession=piSessionId();
  const panes=[{original:a,session},{original:b,session:bSession}];
  const writes:string[]=[],synced:string[]=[];
  const view=[{...a,live:false,holder:false,keep:false},{...b,live:true,holder:true,keep:false},{...c,live:true,holder:true,keep:true}];
  const switches=terminalSwitches({snapshot:async()=>view,roster:async()=>[b,c].map(h=>({...h,session:h===b?bSession:session,ownerPid:h.pid,ownerBirth:h.birth})),
    async setKeep(address,keep){writes.push(address);view.find(t=>t.address===address)!.keep=keep;},
    async sync(address,createdAt,keep){synced.push(`${address}:${createdAt}:${keep}`);}},async()=>epoch);
  const authorized=(id:string,h:typeof c)=>id===session && h.address===c.address && h.createdAt===c.createdAt;
  await expect(switches.read(epoch,panes,()=>false)).rejects.toThrow('terminal-drift');
  expect((await switches.read(epoch,panes,authorized)).map(t=>t.enabled)).toEqual([true,false]);
  expect(synced).toContain('t1:10:false');expect(synced).toContain('t2:11:false');
  await switches.set(epoch,panes[1],true);
  expect((await switches.read(epoch,panes,authorized)).map(t=>t.enabled)).toEqual([true,true]);
  expect(writes).toEqual(['t2']);expect(view[0].keep).toBe(false);
});

it('preserves the closed service switch while checking the exact installed definition',async()=>{
  const f=await fixture({cold:true,replacement:true}),{journal}=await f.inhibit();
  const next='[Service]\nRestart=always\nDescription=successor\n';
  writeFileSync(f.path,next);
  expect((await f.check(journal,'c')).ok).toBe(false);
  f.state.successor=createHash('sha256').update(next).digest('hex');
  f.state.priorDefinition=f.definition;
  expect((await f.check(journal,'d')).ok).toBe(true);
  f.state.priorDefinition='f'.repeat(64);
  expect((await f.check(journal,'e')).ok).toBe(false);
  f.state.priorDefinition=f.definition;
  writeFileSync(f.path,next+'# drift');
  expect((await f.check(journal,'f')).ok).toBe(false);
  expect(f.changes).toEqual([]);
});

it('records a restricted start under ready and verifies the identical live owner on resume',async()=>{
  const f=await fixture({mac:true,running:true});await f.inhibit();
  const {grant,start,reopen}=await f.restricted();
  const receipt=await reopen().startRestricted(grant,start);
  expect(receipt).toMatchObject({pid:23,birth:'successor'});
  expect(JSON.parse(readFileSync(f.file('restricted-service.json'),'utf8'))).toEqual(receipt);
  expect(await reopen().startRestricted(grant,start)).toEqual(receipt);
  expect(await reopen().verifyRestricted(grant)).toEqual(receipt);
  await expect(reopen().verifyRestricted({...grant,root:'8'.repeat(64)})).rejects.toThrow('restricted-service-conflict');
  expect(f.changes.filter(x=>x==='start')).toHaveLength(1);
});

it.each(['exited','different pid','same pid different birth'] as const)('does not restart a restricted service on resume: %s',async fault=>{
  const f=await fixture({mac:true,running:true});await f.inhibit();
  const {grant,start,reopen}=await f.restricted();
  await reopen().startRestricted(grant,start);
  if(fault==='exited')f.state.active=false;
  else if(fault==='different pid')f.state.pid++;
  else f.state.birth='reused';
  const reason=fault==='exited'?'restricted-service-exited':'restricted-service-replaced';
  await expect(reopen().verifyRestricted(grant)).rejects.toThrow(reason);
  await expect(reopen().startRestricted(grant,start)).rejects.toThrow(reason);
  expect(f.changes.filter(x=>x==='start')).toHaveLength(1);
});

it('does not repeat a restricted start when both the reply and the process have gone',async()=>{
  const f=await fixture({mac:true,running:true});await f.inhibit();
  const {grant,start,reopen}=await f.restricted();
  await expect(reopen().startRestricted(grant,async()=>{await start();throw Error('lost reply');})).rejects.toThrow('lost reply');
  f.state.active=false;
  await expect(reopen().startRestricted(grant,start)).rejects.toThrow('restricted-service-unsettled');
  await expect(reopen().verifyRestricted(grant)).rejects.toThrow('restricted-service-unsettled');
  expect(f.changes.filter(x=>x==='start')).toHaveLength(1);
});

it('the ready grant releases only services and the resume actor and observer verify its receipt without starting',async()=>{
  const f=await fixture({mac:true,running:true,paused:true});await f.inhibit();
  const site={...f.site,agentDir:f.root},machine=site.machine,settings=Buffer.from('{}');
  const digest=(data:Buffer|string)=>createHash('sha256').update(data).digest('hex');
  const bytes=(v:unknown)=>Buffer.from(canonicalJson(v));
  const write=(path:string,data:Buffer)=>{mkdirSync(dirname(path),{recursive:true,mode:0o700});writeFileSync(path,data,{mode:0o600,flag:'wx'});};
  const admission=await readAdmission(f.root);if(admission.state!=='valid')throw Error('missing fence');
  const {generation}=admission,head=digest('head'),root=digest('ready'),specSha256=digest('spec'),install=digest('install');
  const jobs=[{mode:'hub-v0' as const,label:hubServiceLabel(f.root,'v0'),definitionSha256:f.definition,node:'/node',path:'/bin',active:true as const,pid:22,birth:'22'}];
  await savePause(f.root,{jobs,phase:'fenced',record:{version:1,run,machine,releaseSha256:specSha256,rosterSha256:specSha256,
    observedAt:1,expiresAt:2,action:nonce,preflight:'/fixture',authoritySha256:specSha256,loadersSha256:specSha256,inhibitionSha256:f.prior.artifact.sha256}},null);
  write(join(f.root,'settings.json'),settings);write(join(f.root,'extensions/spider.ts'),Buffer.from('successor'));
  const action=trialAction(run,machine,'activate',digest(bytes({head,root})));
  write(artifactPath(site,run,action,'act','loader-exclusion.json'),bytes({version:1,run,root,machine,action,install,specSha256,
    revision:40,successorSha256:digest('successor'),loaderExclusion:{admissionGeneration:generation}}));
  const success={kind:'success'},firstApply={machine,ref:{from:{run}}},parent=digest('convert');
  const ready={intent:{step:'ready',action:root,target:machine},revision:40,result:null as object|null};
  const history:object[]=[{intent:{step:'install',action:install},result:success},{intent:{step:'verify'},result:success}];
  const state={revision:40,specSha256,firstApply,outcome:'active',events:[],targets:[{target:machine,history}],
    spec:{run,hub:machine,workers:{[machine]:specSha256},settings:{[machine]:digest(settings)},generations:{[machine]:generation},
      cut:{mode:'apply',id:'ledger-v15',attempt:run,window:{start:0,end:Number.MAX_SAFE_INTEGER}}},
    applyIntent:{child:{target:machine,parent},firstApply:firstApply.ref},progress:{converted:true,ready:false},
    roots:[{intent:{step:'convert',action:parent},result:success},ready],
    children:['db:apply','db:committed'].map(verb=>({verb,target:machine,parent,step:'convert',document:firstApply,result:{outcome:'success'}}))};
  const record={run,site,head:{digest:head},state,current:async()=>state,snapshot:{jobs,staticInspection:{node:'/node'},publication:{serviceSha256:f.definition}}} as unknown as RetainedSite;
  const roster=vi.spyOn(evidence,'readApplyRoster').mockReturnValue({pause:{action:f.pause.action,nonce},inputs:{external:f.prior},roster:{jobs}} as unknown as ReturnType<typeof evidence.readApplyRoster>);
  const original=managers.createManagerJobs;
  const started=vi.fn(async()=>{f.state.active=true;f.state.pid=23;f.state.birth='new';return {ok:true} as const;});
  const manager=vi.spyOn(managers,'createManagerJobs').mockImplementation(ports=>({...original(ports),restoreJobs:started}));
  onTestFinished(()=>{manager.mockRestore();roster.mockRestore();});
  const shim=join(f.root,'extensions/spider.ts');
  writeFileSync(shim,'not the activated successor');
  await expect(restrictedService(record,site,root,'start')).rejects.toThrow('restricted-service-conflict');
  expect(started).not.toHaveBeenCalled();
  expect(await readAdmission(f.root)).toEqual(admission);
  expect(readPause(f.root)).not.toBeNull();
  writeFileSync(shim,'successor');
  const {start}=await restrictedService(record,site,root,'start');
  expect(start).toMatchObject({pid:23,birth:'new'});
  expect(readPause(f.root)).toBeNull();expect(await readAdmission(f.root)).toMatchObject({mode:'services',run,generation});
  expect((await restrictedService(record,site,root,'start')).start).toEqual(start);
  ready.result=success;state.progress.ready=true;state.revision++;
  await expect(restrictedService(record,site,root,'start')).rejects.toThrow('restricted-service-conflict');
  const doc=bytes({version:1,run,machine,root,generation,start});
  const q={run,parent:run,action:digest('resume'),target:machine,step:'resume',verb:'resume',role:'act',specSha256,
    workerSha256:specSha256,inputsSha256:digest(doc),revision:++state.revision,ordinal:7,nonce} as Request;
  history.push({intent:{step:'resume',action:q.action},revision:q.revision,ordinal:7,inputsSha256:q.inputsSha256});
  write(artifactPath(site,run,q.action,'inputs','inputs.json'),doc);mkdirSync(join(site.runDir,run,q.action,'act'),{mode:0o700});
  await restrictedResume(record,site).act(site,q);
  const observed=await restrictedResume(record,site).observe(site,{...q,role:'observe'},nonce);
  expect(observed.facts.jobs).toEqual([{...jobs[0],pid:23,birth:'new'}]);
  f.state.active=false;
  await expect(restrictedResume(record,site).observe(site,{...q,role:'observe'},nonce)).rejects.toThrow('restricted-service-exited');
  expect(started).toHaveBeenCalledTimes(1);
});
