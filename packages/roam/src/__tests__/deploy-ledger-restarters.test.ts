import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { scratchDbPath } from '@spider/db-core/testutil';
import { managerTransition } from '../deploy-manager-transition';
import { grantService,readAdmission,revokePermits,setAdmission } from '../deploy-admission';
import { createRestarterControl, type InhibitionJournal, type PinnedCoreRoute } from '../deploy-inhibit';
import { ledgerSources, observeRestarters, type LedgerSources, type LedgerTrigger } from '../deploy-ledger-managers';
import { checkLedgerInhibition, inhibitLedger, ledgerRestarterPorts, undoLedgerInhibition } from '../deploy-ledger-restarters';
import type { ManagerCommandPorts } from '../maintenance-jobs';
import {artifactPath, type Stage } from '../deploy-wire';
import { deployFakes } from './deploy-fakes';

const run = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const session = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const supervisor = 'spider-roam-supervisor-v0.service';
const terminals = { t1: 't2' };

import { hubServiceLabel } from '../launchd';
async function fixture(options: { armed?:boolean; running?: boolean; cold?: boolean; shell?: boolean; mac?: boolean; disabled?:boolean;leave?:boolean;linuxEnabled?:boolean } = {}) {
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
  const state = { keep: !options.cold, login: !!options.linuxEnabled || !!options.mac && !options.disabled, stuck:false, orphan:false, lostAfter:'', birth:'22', pid:22, queued: false, shell: !!options.shell, crash: false,
    active: !!options.running, core: 'first', boot: 'boot', lost: false, replacement: false, authorized: true,
    coverage: true, dispatched: false, retry: false, resume: false, cron: false, missing: false, job: '', ignored: false, extra: false, extraCron: false, targetJob: '', finished:false, armed:!!options.armed, timerActive: !!options.armed,
    listedExtra:'' };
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
      if (argv[1] === 'list') return reply(`PID Status Label\n- 0 alert${state.listedExtra ? `\n- 0 ${state.listedExtra}` : ''}`);
      if (argv[2] === 'list-unit-files' || argv[2] === 'list-units') {
        return reply(`start.timer disabled\nstart.service disabled\nalert disabled${state.extra ? '\nother.timer enabled' : ''}${state.listedExtra ? `\n${state.listedExtra} enabled` : ''}`);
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
      else if (argv[1] === 'enable' || argv[2] === 'enable') state.login = true;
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
          finished: state.finished, holder: state.lost ? null : state.replacement ? { address: 't2', createdAt: 20, pid: 8, birth: 'eight' } : original },
        { ...idle, channel: 'shell', label: 'hook', enabled: state.shell },
        { ...idle, channel: 'timer', label: 'start.timer', target: 'start.service', enabled:state.armed, queued: state.queued },
        { ...idle, channel: 'target', label: 'start.service', active: state.dispatched },
        { ...idle, channel: 'retry', label: 'internal', enabled: state.retry },
        { ...idle, channel: 'resume', label: 'report', enabled: state.resume },
        { ...idle, channel: 'cron', label: 'task', enabled: state.cron },
        { channel: 'watchdog', label: 'alert', definition, unrelated: definition },
      ];
      if (options.mac) triggers.splice(2, 2);
      return { machine: site.machine, run, boot: state.boot, core: { ...route, coreId: state.core },
        owner: options.mac ? { label: `com.spider.deploy.${run}`, pid: 45, birth: 'owner' } : null,
        coverage: { login: true, retry: true, timer: true, target: true, router: true, watchdog: true,
          shell: true, recovery: true, resume: true, cron: true, side: state.coverage, keep: true },
        service: { original: options.running ? { pid: 22, birth: '22' } : null, definition, pid: state.active ? state.pid : null, birth: state.active ? state.birth : null, authorized: state.authorized },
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
    if(grant)await grantService(root,{run,generation:a.generation,label:options.mac?hub:supervisor,mode:options.mac?'hub-v0':'supervisor-v0',definitionSha256:definition});
    await managerTransition(site,prior,pause,a.generation).restore(async()=>{
      changes.push('start');state.active=true;state.pid=23;state.birth='successor';
    });
  };
  const verifyRestored=async()=>{
    const a=await readAdmission(root);if(a.state!=='valid')throw Error('invalid');
    managerTransition(site,prior,pause,a.generation).verifyRestored(state.pid,state.birth);
  };
  return { root, state, changes, attempt, inhibit, check, restore, file,restoreService,verifyRestored,site,source,manager,route };
}

it.each([{mac:true,id:'org.example.agent'},{mac:false,id:'awake.timer'}])
('ignores an unrelated $id during manager reconciliation',async({mac,id})=>{
  const f=await fixture({mac,running:true,linuxEnabled:true});f.state.listedExtra=id;
  const seen:string[][]=[],runCommand=f.manager.run.bind(f.manager);
  f.manager.run=async(argv,...rest)=>{seen.push([...argv]);return runCommand(argv,...rest);};
  await expect(observeRestarters(f.site,run,f.route,f.manager)).resolves.toMatchObject({inventory:{unknown:[]}});
  expect(seen.some(argv=>argv.includes(id))).toBe(false);
  expect(f.changes.some(change=>change.includes(id))).toBe(false);
});

it('names an unknown Spider launchd job rather than ignoring it',async()=>{
  const f=await fixture({mac:true,running:true});f.state.listedExtra='com.spider.unknown';
  await expect(observeRestarters(f.site,run,f.route,f.manager)).rejects.toThrow('com.spider.unknown');
});

it('holds a listed policy timer when its trigger is absent',async()=>{
  const f=await fixture({running:true,linuxEnabled:true}),sample=f.source.observe.bind(f.source);
  f.source.observe=async(...args)=>{const frame=await sample(...args);return {...frame,triggers:frame.triggers.map(trigger=>
    trigger.channel==='timer' && trigger.label==='start.timer'?{...trigger,label:'different.timer'}:trigger)};};
  await expect(observeRestarters(f.site,run,f.route,f.manager)).rejects.toThrow('start.timer');
});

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
  expect((await f.check(journal)).ok).toBe(true);
  f.state.extra = false;f.state.listedExtra='spider-rogue.timer';
  expect((await f.check(journal)).ok).toBe(false);
  f.state.listedExtra='';f.state.extraCron = true;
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
it.each(['disable','bootout'])('restores an interrupted %s from its manager intent without restarting the original',async phase=>{
  const f=await fixture({mac:true,running:true});
  if(phase==='disable')f.state.lostAfter='disable';else f.state.stuck=true;
  expect((await f.attempt()).check.ok).toBe(false);
  expect(f.state.active).toBe(true);expect(f.state.login).toBe(false);
  await expect(f.restoreService(false)).rejects.toThrow();
  f.state.lostAfter='';await f.restoreService(true);await f.restoreService(true);
  expect(f.state.active && f.state.login).toBe(true);
  expect(f.state.pid).toBe(22);expect(f.state.birth).toBe('22');
  expect(f.changes.filter(row=>row==='start')).toHaveLength(0);
  expect(f.changes.filter(row=>row.includes('bootout'))).toHaveLength(phase==='bootout'?1:0);
  await f.verifyRestored();
});

it('resumes partial recovery after a lost manager enable reply',async()=>{
  const f=await fixture({mac:true,running:true});f.state.stuck=true;
  expect((await f.attempt()).check.ok).toBe(false);
  f.state.lostAfter='enable';await expect(f.restoreService(true)).rejects.toThrow();
  expect(f.state.login && f.state.active).toBe(true);
  f.state.lostAfter='';await f.restoreService(true);await f.verifyRestored();
  expect(f.changes.filter(row=>row.includes('enable'))).toHaveLength(1);
  expect(f.changes).not.toContain('start');
});

it('restores an interrupted systemd disable with the original process still live',async()=>{
  const f=await fixture({linuxEnabled:true,running:true,cold:true});f.state.stuck=true;
  expect((await f.attempt()).check.ok).toBe(false);
  await f.restoreService(true);await f.verifyRestored();
  expect(f.state.login && f.state.active).toBe(true);
  expect(f.changes).toEqual(['disable','stop','enable'].map(verb=>`/usr/bin/systemctl --user ${verb} ${supervisor}`));
});

it('refuses partial manager recovery if the original process birth changed',async()=>{
  const f=await fixture({mac:true,running:true});f.state.stuck=true;
  expect((await f.attempt()).check.ok).toBe(false);f.state.birth='replacement';
  await expect(f.restoreService(true)).rejects.toThrow();
  expect(f.state.login).toBe(false);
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
