// SPDX-License-Identifier: MIT
import { afterAll, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile, readFile, readdir, chmod, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { buildViteFixture as build } from '../../../../scripts/test-fixture-build.js';
import { cacheFixture, testBundleOptions } from '../../../../scripts/test-bundle-fixtures.mjs';
import { createHerdrHarness } from './isolated.js';
import { writeFixturePaneEndpoint } from './endpoint-fixture.js';
import { writePrivateJson } from '../sessions/registry.js';
import { createProcessPresence } from '../sessions/presence.js';
import { processStartTime } from '../../../subagents/src/process-identity.js';
import type { SessionId } from '../contracts.js';
import { readCutoverRecovery } from '../spaces/setup.js';
import { shellQuote } from '../sessions/resume.js';
import type { SetupRequest } from '../setup/installer.js';

export async function until(read: () => Promise<boolean>, timeout = 15000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await read()) return; await delay(25); }
  throw new Error('Isolated fixture did not reach the required state');
}

// The worker stays alive throughout the test. Cutover must wait on the
// matching presence record, not on a bare PID from the process listing.
export async function recordSelectedOwner(globalRoot: string, sessionFile: string): Promise<() => Promise<void>> {
  const presence = createProcessPresence(join(globalRoot, 'herdr'));
  const startIdentity = processStartTime(process.pid);
  if (!startIdentity) throw new Error('Expected a live fixture worker');
  const identity = { pid: process.pid, startIdentity };
  await presence.record({ ...identity, sessionId: 'selected' as SessionId, sessionFile, sessionName: 'Selected', kind: 'top-level', hcAddress: null });
  return () => presence.remove(identity);
}

export function cutoverAppScript(node: string, cli: string, layout: string): string {
  return `#!/bin/sh\ncase "$1" in\n  --version) printf '%s\\n' 'herdr-app 0.1.12' ;;\n  ls) exec /bin/cat ${shellQuote(layout)} ;;\n  *) exec ${shellQuote(node)} ${shellQuote(cli)} app "$@" ;;\nesac\n`;
}
// Each test file builds once, but every case gets its own runtime files and core.
let fixturePrograms: Promise<string> | undefined;
let fixtureBuildRoot: string | undefined;
async function buildFixturePrograms(): Promise<string> {
  const scratch = resolve('.spider/scratch');
  await mkdir(scratch, { recursive: true });
  const root = fixtureBuildRoot = await mkdtemp(join(scratch, 'cutover-build-'));
  const source = join(root, 'entry.ts');
  const module = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)));
  // The generated entry uses the real composition. Only the external app and pi are substituted.
  await writeFile(source, `
import {readFile,writeFile,rename} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
// Load only the code for this role. In particular, layout and version probes
// spawn this entry many times and must not initialize the setup CLI.
import {createHcClient} from ${module('../client/hc.ts')};
import {writePrivateJson} from ${module('../sessions/registry.ts')};
const cliDirectory=dirname(process.argv[1]);
const fixtureRoot=cliDirectory.endsWith('/dist/herdr')?dirname(dirname(cliDirectory)):cliDirectory;
const configPath=join(fixtureRoot,'config.json');
const a=process.argv.slice(2), c=JSON.parse(await readFile(configPath,'utf8'));
const controlPath=join(fixtureRoot,'control.json'), root=c.globalRoot+'/herdr';
const settings=async()=>JSON.parse(await readFile(controlPath,'utf8'));
async function publishJson(path,value) {
  const temporary=path+'.'+process.pid+'.tmp';
  await writeFile(temporary,JSON.stringify(value));
  await rename(temporary,path);
}
if(a[0]==='terminal-shell') {
  // File requests avoid typing into terminals. CLI children inherit a real hc terminal ancestry.
  const {spawn}=await import('node:child_process'), {openSync,closeSync,existsSync}=await import('node:fs');
  const {readdir,writeFile:writeShellFile}=await import('node:fs/promises');
  const directory=join(fixtureRoot,'shell-requests');
  process.env.PATH=join(fixtureRoot,'bin')+':'+process.env.PATH;
  if(a[1])process.env.HC_TERMINAL_ID=a[1];
  await writeFile(directory+'/ready','ready');
  for(;;) {
    for(const file of (await readdir(directory)).filter(file=>file.endsWith('.json'))) {
      const path=directory+'/'+file, request=JSON.parse(await readFile(path,'utf8'));
      await rename(path,path+'.running');
      const out=openSync(request.output,'w'), err=openSync(request.error,'w');
      const child=spawn(process.execPath,[join(fixtureRoot,'cli.mjs'),...request.argv],{cwd:fixtureRoot,env:process.env,stdio:['ignore',out,err]});
      closeSync(out);closeSync(err);
      const outcome=new Promise(resolve=>{child.once('error',error=>resolve({code:1,error:String(error)}));child.once('close',(code,signal)=>resolve({code,signal}));});
      // Hold the write itself so the probe also catches a direct write to the final path.
      const writeFile=request.holdDoneWrite ? async (target,data)=>{
        if(target===request.done||target===request.done+'.tmp') {
          await writeShellFile(target,'');
          await writeShellFile(request.done+'.held','');
          while(!existsSync(request.done+'.go'))await delay(25);
        }
        await writeShellFile(target,data);
      } : writeShellFile;
      const temporary=request.done+'.tmp';
      await writeFile(temporary,JSON.stringify(await outcome));
      await rename(temporary,request.done);
    }
    await delay(25);
  }
} else if(a[0]==='pi-stub') {
  const options=await settings(); if(options.earlyExit)process.exit(23);
  const [{createProcessInventory}, {registerHerdrSessions}, {createTerminalRegistry}, {publishSessionFeed}, {processStartTime}] = await Promise.all([
    import(${module('../../../host/src/herdr/process-inventory.ts')}),
    import(${module('../sessions/register.ts')}),
    import(${module('../sessions/registry.ts')}),
    import(${module('../feed/publisher.ts')}),
    import(${module('../../../subagents/src/process-identity.ts')}),
  ]);
  await delay(options.activationDelay??250);
  const file=a[a.indexOf('--session')+1], header=JSON.parse((await readFile(file,'utf8')).split('\\n')[0]);
  const hc=createHcClient({binary:c.core.binary,env:process.env}), terminal=await hc.caller(process.env);
  const owner={sessionId:header.id,generation:'authoritative',terminal,cwd:process.cwd(),sessionFile:file,name:'Selected'};
  const identity={pid:process.pid,startIdentity:processStartTime(process.pid)};
  const inventory=createProcessInventory(root), handlers=new Map();
  const registration=registerHerdrSessions({on:(name,handler)=>{handlers.set(name,handler);return()=>{};}},{...inventory,registry:createTerminalRegistry(root),processIdentity:identity,launchEnvironment:{agentDirectory:c.agentDirectory,extensionArguments:[]},coreStartedAt:()=>Date.now()-1,env:process.env,owner:()=>owner,currentSession:()=>({...identity,sessionFile:file,sessionName:owner.name,kind:'top-level',hcAddress:terminal.address})});
  await handlers.get('session_start')({}, {mode:'tui',hasUI:true,sessionManager:{getSessionId:()=>header.id}});
  const feed={version:2,sessionId:header.id,generation:owner.generation,revision:1,updatedAt:Date.now(),owner,placement:null,lifecycle:'live',status:{native:null,effective:null,message:null},runs:{rows:[],total:0,truncated:false},ledger:{ready:true,active:0,paused:0,ended:0,due:0,review:0,total:0,staleReport:false,rows:[],truncated:false},triggers:[],pace:{scope:'session',used:null,budget:null,projected:null,remaining:null,periodStart:null,periodEnd:null,updatedAt:null,unavailableReason:'fixture'},approvals:[],notifications:[],ipc:null,errors:[]};
  // Publish one record per process before the feed signals a live owner.
  await publishJson(join(fixtureRoot,'launches',randomUUID()+'.json'),{...identity,sessionFile:file,sessionId:header.id,cwd:process.cwd()});
  const publish=async()=>{feed.updatedAt=Date.now();await publishSessionFeed(root,feed);}; await publish();
  const timer=setInterval(()=>{void publish();},1000);
  await writeFile(join(fixtureRoot,'ready'),'ready');
  while(!(await settings()).exit)await delay(25);
  clearInterval(timer); await registration.dispose(); await hc.dispose();
} else if(a[0]==='app') {
  if(a[1]==='--version'){console.log('herdr-app 0.1.12');process.exit(0);}
  const docPath=join(fixtureRoot,'layout.json'), doc=JSON.parse(await readFile(docPath,'utf8'));
  const command=a[2], flag=k=>a[a.indexOf('--'+k)+1];
  if(a[1]==='ls'){console.log(JSON.stringify(doc));process.exit(0);}
  const hc=createHcClient({binary:c.core.binary,env:process.env}); let reply={};
  if(command==='space.new'||command==='tab.new') {
    let space=command==='space.new'?{id:randomUUID(),name:flag('name'),tabs:[]}:doc.spaces.find(s=>s.id===flag('space'));
    if(command==='space.new')doc.spaces.push(space);
    const id=randomUUID(), argv=JSON.parse(flag('argv'));
    const handle=await hc.run({argv,cwd:flag('folder'),parent:null,outliveParent:true,background:true,noNotify:true,labels:{'herdr.space':space.id,'herdr.tab':id}});
    space.tabs.push({id,name:command==='space.new'?flag('tab'):flag('name'),terminals:[{terminal:handle.address,pane:randomUUID()}]});reply={space:space.id,tab:id,terminal:handle.address};
  } else if(command==='tab.rename') {for(const s of doc.spaces)for(const t of s.tabs)if(t.id===flag('id'))t.name=flag('name');}
  else if(command==='tab.close') {for(const s of doc.spaces){for(const t of s.tabs)if(t.id===flag('id')){await hc.kill(t.terminals[0].terminal).catch(()=>{});await hc.rm(t.terminals[0].terminal);}s.tabs=s.tabs.filter(t=>t.id!==flag('id'));}}
  else if(!['space.select','layout.switch','app.theme'].includes(command))throw Error('Unexpected app command '+command);
  await publishJson(docPath,doc); await hc.dispose();
  if((await settings()).lostReply && ['space.new','tab.new'].includes(command)){const v=await settings();delete v.lostReply;await writePrivateJson(controlPath,v);process.kill(process.ppid,'SIGKILL');await delay(50);process.exit(1);}
  console.log(JSON.stringify(reply));
} else {
  const {createProductionHerdrCliPorts}=await import(${module('../../../host/src/herdr/ports.ts')});
  const ports=createProductionHerdrCliPorts(fixtureRoot,process.env);
  try {
    const request=await ports.request(configPath);
    if(a[0]==='spaces') {
      const {setupSpaces}=await import(${module('../spaces/setup.ts')});
      const result=await setupSpaces(c,ports.spacePorts(request)); console.log(JSON.stringify(result));
    } else if(a[0]==='setup-cutover') {
      const {setupHerdr}=await import(${module('../setup/installer.ts')});
      const parts=await ports.setupParts(request);
      // Installation plans are not under test; real settings/notes, transaction, preflight and cutover remain.
      await setupHerdr(request,{...parts,stageLook:async()=>[],installFiles:async()=>[],generateTemplates:async()=>[],installResume:async()=>[],ensureRuntime:async()=>[],verify:async()=>({checks:[],failures:[],warnings:[]})});
    } else {
      const {runHerdrCli}=await import(${module('../setup/cli.ts')});
      process.exitCode=await runHerdrCli(a,ports);
    }
  } finally {await ports.dispose();}
}
`);
  // Faults kill the real CLI after its durable journal write, without changing the shipped implementation.
  const fault = `
    if (process.env.CUTOVER_FAULT_FILE) {
      const fs = await import('node:fs/promises'); const file = process.env.CUTOVER_FAULT_FILE;
      const value = JSON.parse(await fs.readFile(file, 'utf8'));
      if (value.kind === __KIND__) {
        value.seen = (value.seen ?? 0) + 1;
        if (value.seen === value.at) value.kind = 'spent';
        const temporary = file + '.tmp';
        await fs.writeFile(temporary, JSON.stringify(value));
        await fs.rename(temporary, file);
        if (value.kind === 'spent') process.kill(process.pid, 'SIGKILL');
      }
    }`;
  const options = await testBundleOptions('cutover', await readFile(source, 'utf8'));
  return cacheFixture({ ...options, build: async out => {
  await build({ configFile: false, logLevel: 'silent', define: { 'import.meta.spiderHerdrRuntimeEntry': 'false', 'import.meta.spiderPaneEndpointEntry': 'false' }, ssr: { noExternal: true }, plugins: [{ name: 'journal-faults', transform(code, id) {
    if (id.endsWith('/host/src/herdr/ports.ts')) {
      const site = "const child = spawn(spawnRequest.argv[0], spawnRequest.argv.slice(1),";
      if (!code.includes(site)) throw new Error('Session launcher site not found');
      const guard = `if (spawnRequest.argv[0] !== 'pi' || spawnRequest.env.PATH?.split(':')[0] !== join(packageRoot, 'bin') || spawnRequest.env.PI_CODING_AGENT_DIR !== join(packageRoot, 'p')) throw new Error('Unexpected session launcher'); `;
      return code.replace(site, guard + site);
    }
    if (id.endsWith('/sessions/launcher.ts')) {
      const site = /await ports\.publishMapping\?\.\(result,\s*\{\s*\.\.\.request,\s*sessionFile:\s*file,\s*environment\s*\}\);\s*return result;/;
      if (!site.test(code)) throw new Error('Resume publication site not found');
      return code.replace(site, `
        const gateFs = await import('node:fs/promises');
        const gateRoot = request.cwd;
        const gateEnabled = await gateFs.access(join(gateRoot, 'resume-gate-enabled')).then(() => true, () => false);
        if (gateEnabled) {
          await gateFs.writeFile(join(gateRoot, 'resume-gate-paused'), 'paused');
          while (!await gateFs.access(join(gateRoot, 'resume-gate-release')).then(() => true, () => false))
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        await ports.publishMapping?.(result, { ...request, sessionFile: file, environment });
        if (gateEnabled) await gateFs.writeFile(join(gateRoot, 'resume-gate-finished'), 'finished');
        return result;`);
    }
    if (id.endsWith('/spaces/setup.ts')) {
      const site = /await writePrivateJson\(path,\s*\{\s*\.\.\.journal,\s*version:\s*2,\s*tabs,?\s*\}\);/g;
      if (code.match(site)?.length !== 1) throw new Error('Expected one spaces journal fault site');
      return code.replace(site, match => match + fault.replace('__KIND__', "'spaces'"));
    }
    if (id.endsWith('/setup/backup.ts')) {
      const site = /await atomicWrite\(path, bytes, (?:0o600|384), current.hash\);/;
      if (!site.test(code)) throw new Error('Installer journal fault site not found');
      return code.replace(site, match => match + fault.replace('__KIND__', "'installer'"));
    }
  } }], build: { ssr: source, outDir: out, emptyOutDir: false, rollupOptions: { external: id => id.startsWith('node:') || ['@earendil-works/', 'better-sqlite3', 'sqlite-vec', 'onnxruntime-', 'fastembed', '@huggingface/', '@xenova/', 'turndown', 'typebox'].some(prefix => id.startsWith(prefix)), output: { entryFileNames: 'cli.mjs' } } } });
  } });
}
function sharedFixturePrograms(): Promise<string> { return fixturePrograms ??= buildFixturePrograms(); }
afterAll(async () => { if (fixtureBuildRoot) await rm(fixtureBuildRoot, { recursive: true, force: true }); });

export async function fixture(mode: 'fake' | 'hc', terminalShell = false): Promise<{
    h: import("./isolated.js").HerdrHarness;
    root: string;
    cli: string;
    request: SetupRequest;
    file: string;
    control: string;
    run: (args: string[], more?: NodeJS.ProcessEnv) => {
        child: import("child_process").ChildProcessByStdio<null, import("stream").Readable, import("stream").Readable>;
        result: Promise<{
            code: number | null;
            signal: NodeJS.Signals | null;
            stdout: string;
            stderr: string;
        }>;
    };
    runInTerminal: (args: string[], options?: { holdDoneWrite?: boolean }) => Promise<{
        done: string;
        result: Promise<any>;
        cancel: () => Promise<void>;
    }>;
    shellArgv: string[];
    launches: () => Promise<{ sessionId: string }[]>;
    startTerminalShell: (kept?: import("../contracts.js").Owner | null) => Promise<void>;
    stopOwners: () => Promise<void>;
}> {
  const h = await createHerdrHarness(mode), root = h.root, bin = join(root, 'bin'); await mkdir(bin);
  execFileSync('git', ['init', '-q', root]);
  const configPath = join(root, 'config.json'), control = join(root, 'control.json');
  const programs = await sharedFixturePrograms();
  await cp(programs, root, { recursive: true });
  // Production session launches enter through dist/herdr/cli.mjs.
  await cp(programs, join(root, 'dist/herdr'), { recursive: true });
  await writeFile(control, '{}');
  await writeFixturePaneEndpoint(root);
  const cli = join(root, 'cli.mjs'), app = join(bin, 'app');
  await writeFile(join(bin, 'pi'), `#!/bin/sh\nexec ${shellQuote(h.nodeBinary)} ${shellQuote(cli)} pi-stub "$@"\n`); await chmod(join(bin, 'pi'), 0o700);
  await writeFile(app, cutoverAppScript(h.nodeBinary, cli, join(root, 'layout.json'))); await chmod(app, 0o700);
  await writeFile(join(bin, 'ps'), '#!/bin/sh\nif [ "$1" = -U ]; then exit 0; fi\nexec /bin/ps "$@"\n'); await chmod(join(bin, 'ps'), 0o700);
  h.localEnv.PATH = bin + ':' + h.localEnv.PATH; h.remoteEnv.PATH = bin + ':' + h.remoteEnv.PATH;
  const file = join(root, 'selected.jsonl'); await writeFile(file, JSON.stringify({ type: 'session', version: 3, id: 'selected', cwd: root }) + '\n' + JSON.stringify({ type: 'session_info', name: 'Selected' }) + '\n');
  await mkdir(join(h.directories.agent, 'sessions')); await writeFile(join(root, 'layout.json'), '{"spaces":[]}');
  await mkdir(join(root, 'packages/herdr/assets/look'), { recursive: true }); await writeFile(join(root, 'packages/herdr/assets/look/patches.json'), JSON.stringify({ version: 1, upstreamVersion: '0.1.12', mods: { agents: [], spaces: [], pane: [], tabs: [] } }));
  const config = { enabled: true, app: { binary: app, home: h.directories.app }, core: { binary: h.hcBinary, config: join(h.localEnv.XDG_CONFIG_HOME!, 'herdr-core/config.toml') }, agentDirectory: h.directories.agent, globalRoot: h.directories.global, shellRc: join(root, 'rc'), spaces: [{ name: 'Selected space', sessions: [{ file }] }], machines: [], limits: { auxiliaryPanes: 2, completedRows: 50, completedHours: 24 }, retention: { foregroundDays: 7 }, admin: { wrappers: [] } };
  await writeFile(configPath, JSON.stringify(config));
  const request: SetupRequest = { config, configPath, packageRoot: root, journalRoot: join(config.globalRoot, 'herdr/setup') };
  h.localEnv.SPIDER_GLOBAL_ROOT = config.globalRoot;
  await h.start();
  const shellRequests = join(root, 'shell-requests'); await mkdir(shellRequests);
  const launchDirectory = join(root, 'launches'); await mkdir(launchDirectory);
  const launches = async (): Promise<{ sessionId: string }[]> => {
    const files = (await readdir(launchDirectory)).filter(file => file.endsWith('.json'));
    return Promise.all(files.map(async file => JSON.parse(await readFile(join(launchDirectory, file), 'utf8'))));
  };
  const shellArgv = [h.nodeBinary, cli, 'terminal-shell'];
  const startTerminalShell = async (kept?: typeof h.owner) => {
    await import('node:fs/promises').then(fs => fs.rm(join(shellRequests, 'ready'), { force: true }));
    const handle = await h.hc.run({ argv: [...shellArgv, ...(kept ? [kept.terminal.address] : [])], cwd: root, labels: {}, background: true, outliveParent: true, noNotify: true });
    const identity = { ...await h.hc.identity(), address: handle.address, terminalId: handle.address as never };
    if (kept) {
      // The fake has no keeper. Model its restarted terminal with the new shell's real PID.
      const next = await h.cli(['get', handle.address, '--json']) as Record<string, unknown>;
      await h.emitCore({ type: 'restarted', terminal: kept.terminal.address, data: { ...next, address: kept.terminal.address } });
      await until(async () => (await h.cli(['get', kept.terminal.address, '--json']) as { pid?: number }).pid === next.pid);
    } else h.owner = { ...h.owner!, terminal: identity };
    await until(async () => existsSync(join(shellRequests, 'ready')));
  };
  if (terminalShell) await startTerminalShell();
  const runInTerminal = async (args: string[], { holdDoneWrite }: { holdDoneWrite?: boolean } = {}) => {
    const id = randomUUID(), output = join(shellRequests, id + '.out'), error = join(shellRequests, id + '.err'), done = join(shellRequests, id + '.done');
    await writePrivateJson(join(shellRequests, id + '.json'), { argv: args, output, error, done, holdDoneWrite });
    const result = (async () => {
      for (;;) {
        if (existsSync(done)) return { ...JSON.parse(await readFile(done, 'utf8')), stdout: await readFile(output, 'utf8'), stderr: await readFile(error, 'utf8') };
        if (!existsSync(root)) return { code: null, signal: 'SIGHUP', stdout: '', stderr: 'Fixture closed' };
        await delay(25);
      }
    })();
    return { done, result, cancel: () => h.hc.kill(h.owner!.terminal.address) };
  };
  const env = { ...h.localEnv }; delete env.HC_TERMINAL_ID; delete env.HC_TERMINAL_SOCKET;
  const run = (args: string[], more: NodeJS.ProcessEnv = {}) => {
    const child = spawn(h.nodeBinary, [cli, ...args], { cwd: root, env: { ...env, ...more }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
    const result = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr })); });
    return { child, result };
  };
  const stopOwners = async () => { await writePrivateJson(control, { exit: true }); await until(async () => !(await launches()).length || (await Promise.all((await readCutoverRecovery(join(config.globalRoot, 'herdr/spaces'))).createdTabs.map(async tab => (await h.hc.get(tab.terminal)).state))).every(state => state === 'finished')); };
  return { h, root, cli, request, file, control, run, runInTerminal, shellArgv, launches, startTerminalShell, stopOwners };
}
export const realCoreAvailable: boolean = existsSync(process.env.SPIDER_HERDR_HC_BINARY ?? join(homedir(), '.local/bin/hc'));

export function registerJournalCrashTests(test: ReturnType<typeof it.skipIf>, mode: 'fake' | 'hc', selected: readonly string[]): void {
  for (const kind of ['spaces', 'installer']) for (let at = 1; at <= (kind === 'spaces' ? 4 : 5); at++) {
    if (!selected.includes(`${kind}:${at}`)) continue;
    test(`cutover recovers a crash after ${kind} journal step ${at} (${mode})`, async () => {
      const f = await fixture(mode);
      try {
        const fault = join(f.root, 'fault.json'); await writeFile(fault, JSON.stringify({ kind, at }));
        const first = await f.run(['setup-cutover'], { CUTOVER_FAULT_FILE: fault }).result;
        expect(first.signal, first.stderr).toBe('SIGKILL'); expect(JSON.parse(await readFile(fault, 'utf8')).kind).toBe('spent');
        const retry = await f.run(['setup-cutover'], { CUTOVER_FAULT_FILE: fault }).result; expect(retry.code, retry.stderr).toBe(0);
        expect((await readCutoverRecovery(join(f.request.config.globalRoot, 'herdr/spaces'))).createdTabs).toHaveLength(1);
        expect(await f.launches()).toHaveLength(1);
        await f.stopOwners();
        const rollback = await f.run(['rollback', '--config', f.request.configPath]).result; expect(rollback.code, rollback.stderr).toBe(0);
        expect((await readCutoverRecovery(join(f.request.config.globalRoot, 'herdr/spaces'))).entries).toEqual([]);
      } finally { await f.h.close(); }
      expect(await f.h.remainingOwnedResources()).toEqual([]);
    }, 60000);
  }
}
