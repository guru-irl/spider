import { piSessionId } from "./deploy-session-fixture";
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createInterface } from 'node:readline';
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, onTestFinished, test, vi } from "vitest";
import { openSqliteRaw } from "@spider/db-core";
import { deployFakes } from "./deploy-fakes";
import { assertQuiet, captureRoster, census, readSelection } from "../deploy-roster";
import * as rosterApi from "../deploy-roster";
import * as processEvidence from "../deploy-processes";
import { openDiagnosticSnapshot } from "../diagnostic-snapshot";

const observation = vi.hoisted(() => ({ read: vi.fn<() => Promise<unknown>>() }));
// Load the real evidence helpers while substituting the OS snapshot at the roster boundary.
vi.mock("../deploy-processes", async importOriginal => ({ ...await importOriginal<typeof import("../deploy-processes")>(), observeProcesses: observation.read }));

test("census entry points reject missing or invalid strictness", async () => {
  const site = deployFakes().site;
  const at = {run:'00000000-0000-4000-8000-000000000003',action:'a'.repeat(64),slot:'act'};
  const from = {external:at,writers:at};
  const roster = null as unknown as Parameters<typeof census>[1];
  const external = null as unknown as Parameters<typeof captureRoster>[1];
  for (const strict of [undefined,'other']) {
    await expect(captureRoster(site,external,at,at,null,strict as never)).rejects.toThrow();
    await expect(census(site,roster,from,at,strict as never)).rejects.toThrow();
    await expect(assertQuiet(site,roster,from,at,strict as never)).rejects.toThrow();
  }
});

test("owner absence is tied to boot and process birth", async () => {
  expect('ownerAbsences' in processEvidence).toBe(true);
  const saved = [11,12,13,14].map(pid => ({boot:'boot',home:{owner:{pid,birth:`birth-${pid}`}}}));
  const api = processEvidence as unknown as {ownerAbsences:(rows:typeof saved,boot:string,probe:(pid:number)=>Promise<unknown>)=>Promise<readonly {pid:number;birth:string}[]>};
  const probe = async (pid:number) => pid === 11 ? {kind:'absent'} : pid === 12 ? {kind:'live',startIdentity:'replacement',pi:true} : pid === 13 ? {kind:'unknown'} : {kind:'live',startIdentity:'birth-14',pi:true};
  expect(await api.ownerAbsences(saved,'boot',probe)).toEqual([{pid:11,birth:'birth-11'},{pid:12,birth:'birth-12'}]);
  expect(await api.ownerAbsences(saved,'other-boot',probe)).toEqual([]);
  expect(await api.ownerAbsences([saved[0]],'boot',async()=>{throw new Error('unreadable');})).toEqual([]);
  await expect(api.ownerAbsences([saved[0],saved[0]],'boot',probe)).rejects.toThrow('duplicate-owner');
});

test("partial local process observations remain unknown", async () => {
  expect('observeKnownProcesses' in processEvidence).toBe(true);
  const site = deployFakes().site;
  const saved = [{boot:'boot',home:{sessionId:piSessionId(1),owner:{pid:11,birth:'birth'}}}];
  const api = processEvidence as unknown as {observeKnownProcesses:(target:typeof site,rows:typeof saved,sources:unknown)=>Promise<unknown>};
  const sources = {identity:async()=>({machineId:site.machine,role:site.role}),boot:async()=> 'boot',uid:()=>123,jobs:async()=>[],probe:async()=>({kind:'absent'}),
    presence:async()=>[],locks:async()=>[],pending:async()=>[],candidates:async()=>[],feed:async()=>0,inspect:async()=>null,uidOf:async()=>null,terminal:async()=>null,home:async()=>null,holders:async()=>[],activity:async()=>({busy:[],unknown:0,details:[]}),detached:async()=>({busy:[],unknown:0,details:[]})};
  expect(await api.observeKnownProcesses(site,saved,sources)).toMatchObject({boot:'boot',uid:123,unknown:1,rows:[],absent:[{pid:11,birth:'birth'}]});
  await expect(api.observeKnownProcesses(site,saved,{...sources,holders:async()=>{throw Object.assign(Error(),{code:'EACCES'});}}))
    .resolves.toMatchObject({unknown:2,unknownWriters:[{kind:'inventory-incomplete'},{kind:'holder-unavailable'}]});
  await expect(api.observeKnownProcesses(site,saved,{...sources,identity:async()=>({machineId:'other',role:site.role})})).rejects.toThrow();
});

test("live or unverifiable feed writers remain unknown", async () => {
  const row = {session:piSessionId(1),pid:42,birth:'birth',generation:'generation'};
  const ports = {list:async()=>[row],uidOf:async()=>123,probe:async()=>({kind:'live' as const,startIdentity:'birth',pi:true})};
  const evidence:processEvidence.UnknownWriter[] = [];
  expect(await processEvidence.readFeedWriters('/fixture/herdr',123,ports,writer => evidence.push(writer))).toBe(1);
  expect(evidence).toEqual([{kind:'feed',session:piSessionId(1),pid:42,birth:'birth'}]);
  expect(await processEvidence.readFeedWriters('/fixture/herdr',123,{...ports,list:async()=>[]})).toBe(0);
  expect(await processEvidence.readFeedWriters('/fixture/herdr',123,{...ports,probe:async()=>({kind:'absent' as const})})).toBe(0);
  expect(await processEvidence.readFeedWriters('/fixture/herdr',123,{...ports,probe:async()=>({kind:'live' as const,startIdentity:'reused',pi:true})})).toBe(0);
  expect(await processEvidence.readFeedWriters('/fixture/herdr',123,{...ports,probe:async()=>({kind:'unknown' as const})})).toBe(1);
  let scans = 0;
  await expect(processEvidence.readFeedWriters('/fixture/herdr',123,{...ports,list:async()=>++scans === 1 ? [row] : []})).rejects.toThrow();
  await expect(processEvidence.readFeedWriters('/fixture/herdr',123,{...ports,list:async()=>{throw Error('unreadable');}})).rejects.toThrow();
});

test("feed records require private single-link files", async () => {
  const root = mkdtempSync(join(tmpdir(),'roster-feed-'));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const directory = join(root,'feed-writers'), file = join(directory,`${piSessionId(1)}.json`);
  const uid = process.getuid!(), ports = {list:(base:string)=>processEvidence.readFeedWriterRecords(base,uid),uidOf:async()=>uid,probe:async()=>({kind:'live' as const,startIdentity:'birth',pi:true})};
  expect(await processEvidence.readFeedWriters(root,uid,ports)).toBe(0);
  mkdirSync(directory,{mode:0o700});
  writeFileSync(file,JSON.stringify({pid:42,startIdentity:'birth',generation:'generation'}),{mode:0o600});
  expect(await processEvidence.readFeedWriters(root,uid,ports)).toBe(1);
  expect(await processEvidence.readFeedWriters(root,uid,{...ports,probe:async()=>({kind:'absent' as const})})).toBe(0);
  linkSync(file,join(directory,'alias'));
  await expect(processEvidence.readFeedWriters(root,uid,ports)).rejects.toThrow();
  unlinkSync(join(directory,'alias')); chmodSync(file,0o644);
  await expect(processEvidence.readFeedWriters(root,uid,ports)).rejects.toThrow();
  unlinkSync(file); symlinkSync(join(root,'other'),file);
  await expect(processEvidence.readFeedWriters(root,uid,ports)).rejects.toThrow();
});

test("saved owners retain detached activity after their process exits", async () => {
  const site = deployFakes().site, sessionId = piSessionId(1);
  const saved = [{boot:'boot',home:{sessionId,owner:{pid:11,birth:'birth'}}}];
  const api = processEvidence as unknown as {observeKnownProcesses:(target:typeof site,rows:typeof saved,sources:unknown)=>Promise<{busy:unknown[];unknown:number}>};
  const sources = {identity:async()=>({machineId:site.machine,role:site.role}),boot:async()=> 'boot',uid:()=>123,jobs:async()=>[],probe:async()=>({kind:'absent'}),
    presence:async()=>[],locks:async()=>[],pending:async()=>[],candidates:async()=>[],feed:async()=>0,inspect:async()=>null,uidOf:async()=>null,terminal:async()=>null,home:async()=>null,holders:async()=>[],activity:async()=>({busy:[],unknown:0,details:[]}),
    detached:async()=>({busy:[{session:sessionId,kind:'write',ageMs:1000}],unknown:0,details:[{session:sessionId,kind:'write',id:'job-1',ageMs:1000}]})};
  expect(await api.observeKnownProcesses(site,saved,sources)).toMatchObject({unknown:1,busy:[{session:sessionId,kind:'write',ageMs:1000}]});
  expect(await api.observeKnownProcesses(site,saved,{...sources,detached:async()=>({busy:[],unknown:0,details:[]})})).toMatchObject({unknown:1,busy:[]});
  expect(await api.observeKnownProcesses(site,saved,{...sources,detached:async()=>{throw Error('unreadable');}})).toMatchObject({unknown:2,busy:[]});
});

test("home observation distinguishes a managed home from a verified resident", async () => {
  expect('readObservedHome' in processEvidence).toBe(true);
  const root = mkdtempSync(join(tmpdir(),'roster-home-'));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  const db = openSqliteRaw(join(root,'spider.db'));
  try { db.exec('CREATE TABLE session_homes (session_id TEXT PRIMARY KEY, machine_id TEXT, epoch INTEGER, state TEXT, destination TEXT, move_id TEXT, updated_at INTEGER)'); }
  finally { db.close(); }
  const sessionId = piSessionId(1);
  const site = {...deployFakes().site,root};
  const record = {sessionId,pid:11,startIdentity:'birth',build:{sha:'abcdef0',builtAt:'2026-01-01T00:00:00.000Z',version:'1.0.0',dirty:false}};
  const api = processEvidence as unknown as {readObservedHome:(target:typeof site,record:unknown)=>Promise<unknown>};
  expect('readWatchedPaths' in processEvidence).toBe(true);
  const watch = processEvidence as unknown as {readWatchedPaths:(target:typeof site,rows:readonly unknown[])=>{files:string[];roots:string[]}};
  expect(watch.readWatchedPaths(site,[])).toMatchObject({files:[join(root,'spider.db')],roots:expect.arrayContaining([root,site.agentDir])});
  const catalog = openSqliteRaw(join(root,'spider.db'));
  catalog.exec('CREATE TABLE roam_store_links(store_key TEXT PRIMARY KEY,file TEXT,storage TEXT,machine_id TEXT,stream_id TEXT,dev TEXT,ino TEXT); CREATE TABLE roam_folder_associations(path TEXT,git_common_dir TEXT); CREATE TABLE projects(db_path TEXT)');
  const linked = join(root,'linked','project.db'), folder = join(root,'checkout'), common = join(root,'git-common');
  catalog.prepare('INSERT INTO roam_store_links VALUES(?,?,?,?,?,?,?)').run('worktree:repo:checkout',linked,'private',site.machine,'00000000-0000-4000-8000-000000000002','1','2');
  catalog.prepare('INSERT INTO roam_folder_associations VALUES(?,?)').run(folder,common);
  catalog.prepare('INSERT INTO projects VALUES(?)').run(join(folder,'.spider','project.db')); catalog.close();
  const digest = () => createHash('sha256').update(readFileSync(join(root,'spider.db'))).digest('hex');
  const original = digest();
  expect(watch.readWatchedPaths(site,[])).toMatchObject({files:expect.arrayContaining([linked,join(folder,'.spider','project.db'),join(common,'spider','repo.db')]),roots:expect.arrayContaining([folder])});
  expect(processEvidence.readScratchRoots(site)).toEqual([
    join(root,'roam','state','d18d484be183932b23dbdcb11c9b038113231b3ffce028a8dd01b610d09e034a','agent-tmp'),
    join(root,'scratch'), join(folder,'.spider','scratch'),
  ].sort());
  expect(await api.readObservedHome(site,record)).toMatchObject({sessionId,machine:site.machine,epoch:null,owner:{pid:11,birth:'birth'},role:'ordinary'});
  const hub = {...site,role:'hub' as const};
  expect(await api.readObservedHome(hub,record)).toMatchObject({sessionId,machine:site.machine,epoch:null,owner:{pid:11,birth:'birth'},role:'ordinary'});
  expect(digest()).toBe(original);
  const writer = openSqliteRaw(join(root,'spider.db'));
  try { writer.prepare('INSERT INTO session_homes VALUES (?,?,?,?,?,?,?)').run(sessionId,site.machine,3,'running',null,null,1); }
  finally { writer.close(); }
  const managed = digest();
  expect(await api.readObservedHome(site,record)).toMatchObject({sessionId,machine:site.machine,epoch:3,owner:{pid:11,birth:'birth'},role:'ordinary'});
  expect(digest()).toBe(managed);
  const moving = openSqliteRaw(join(root,'spider.db'));
  try { moving.prepare('UPDATE session_homes SET state=?, destination=?').run('moving','other'); }
  finally { moving.close(); }
  expect(await api.readObservedHome(site,record)).toBeNull();
});

test("terminal evidence pins the shell and proves the Pi child", async () => {
  expect('readObservedTerminal' in processEvidence).toBe(true);
  const site = deployFakes().site, sessionId = piSessionId(1);
  const core = {coreId:'core',socket:'/fixture/socket',sessionNamespace:'fixture'};
  const identity = {...core,terminalId:'terminal',address:'core:terminal'};
  const record = {sessionId,pid:11,startIdentity:'pi-birth',sessionFile:'/fixture/session',hcAddress:identity.address};
  const mapping = {owner:{sessionId,sessionFile:record.sessionFile,cwd:'/fixture/project',terminal:identity},environment:{agentDirectory:site.agentDir}};
  let calls = 0;
  const ports = {uid:()=>123,associations:async()=>[mapping],core:async()=>{calls++;return core;},get:async()=>({address:identity.address,state:'live',pid:10,created_ms:123,identity:'terminal-birth',labels:{'herdr.space':'space-1','herdr.tab':'tab-2'}}),
    probe:async(pid:number)=>({kind:'live',startIdentity:pid === 10 ? 'shell-birth' : 'pi-birth',pi:pid === 11}),uidOf:async()=>123,cwd:async()=>'/fixture/project',
    tree:async()=>({descendants:[{pid:11,startIdentity:'pi-birth',command:'pi'}],groups:[]})};
  const api = processEvidence as unknown as {readObservedTerminal:(target:typeof site,record:unknown,ports:unknown)=>Promise<unknown>};
  expect(await api.readObservedTerminal(site,record,ports)).toMatchObject({id:'terminal',address:'core:terminal',core:'core',createdAt:123,pid:10,birth:'shell-birth',cwd:'/fixture/project',placement:{space:'space-1',tab:'tab-2'},members:[{pid:11,birth:'pi-birth'}]});
  expect(calls).toBe(2);
  let labelReads = 0;
  const changedLabels = {...ports,get:async()=>({address:identity.address,state:'live',pid:10,created_ms:123,identity:'terminal-birth',labels:{'herdr.space':'space-1','herdr.tab':++labelReads === 1 ? 'tab-2' : 'tab-3'}})};
  expect(await api.readObservedTerminal(site,record,changedLabels)).toBeNull();
  const noLabels = {...ports,get:async()=>({address:identity.address,state:'live',pid:10,created_ms:123,identity:'terminal-birth'})};
  expect(await api.readObservedTerminal(site,record,noLabels)).toBeNull();
  const unplaced = {...ports,get:async()=>({address:identity.address,state:'live',pid:10,created_ms:123,identity:'terminal-birth',labels:{}})};
  expect(await api.readObservedTerminal(site,record,unplaced)).toMatchObject({placement:{space:null,tab:null}});
  let coreCalls = 0;
  const changedCore = {...ports,core:async()=>++coreCalls === 1 ? core : {...core,coreId:'different'}};
  expect(await api.readObservedTerminal(site,record,changedCore)).toBeNull();
  const uncertain = {...ports,tree:async()=>({descendants:[{pid:11,startIdentity:'pi-birth',command:'pi',ancestryVerified:false}],groups:[]})};
  expect(await api.readObservedTerminal(site,record,uncertain)).toMatchObject({members:[]});
  let shellReads = 0;
  const changedUid = {...ports,uidOf:async(pid:number)=>pid === 10 && ++shellReads > 1 ? 999 : 123};
  expect(await api.readObservedTerminal(site,record,changedUid)).toBeNull();
  let mappingReads = 0;
  const changedMapping = {...ports,associations:async()=>++mappingReads === 1 ? [mapping] : [{...mapping,owner:{...mapping.owner,cwd:'/fixture/other'}}]};
  expect(await api.readObservedTerminal(site,record,changedMapping)).toBeNull();
});

test("process inventory recognizes Pi, detached supervisors and intercom brokers", () => {
  expect('parseProcessCandidates' in processEvidence).toBe(true);
  const api = processEvidence as unknown as {parseProcessCandidates:(output:string)=>unknown};
  const output = '11 pi pi\n12 node node /fixture/dist/subagent-supervisor.mjs --run x\n13 node node /fixture/dist/intercom/broker.mjs\n14 node node /fixture/other.mjs\n';
  expect(api.parseProcessCandidates(output)).toEqual([{pid:11,kind:'pi'},{pid:12,kind:'supervisor'},{pid:13,kind:'broker'}]);
  expect(()=>api.parseProcessCandidates('not a process row')).toThrow();
});

test("a stable first inventory needs no retry even when probes are slow", async () => {
  let reads = 0;
  const ports = {
    table:async()=>{reads++; return '11 pi pi\n12 node node /fixture/dist/subagent-supervisor.mjs\n';},
    uidOf:async()=>123, probe:async(pid:number)=>({kind:'live' as const,startIdentity:`birth-${pid}`,pi:pid === 11}),
    now:()=>reads ? 2001 : 0,
  };
  expect(await processEvidence.readRelevantProcesses(123,ports)).toEqual([{pid:11,birth:'birth-11',uid:123,kind:'pi'},{pid:12,birth:'birth-12',uid:123,kind:'supervisor'}]);
  expect(reads).toBe(2);
});

test("candidate inventory discards a changed table and probes the whole stable replacement", async () => {
  const initial = '11 pi pi\n12 node node /fixture/dist/subagent-supervisor.mjs\n';
  const stable = '13 node node /fixture/dist/intercom/broker.mjs\n11 pi pi\n';
  let reads = 0;
  const probes:number[] = [];
  const result = await processEvidence.readRelevantProcesses(123,{
    table:async()=>++reads === 1 ? initial : stable,
    uidOf:async()=>reads === 1 ? 456 : 123,
    async probe(pid) {
      probes.push(pid);
      return {kind:'live',startIdentity:`birth-${reads}-${pid}`,pi:pid === 11};
    },
  });
  expect(result).toEqual([{pid:11,birth:'birth-3-11',uid:123,kind:'pi'},{pid:13,birth:'birth-3-13',uid:123,kind:'broker'}]);
  expect(reads).toBe(4);
  expect(probes).toEqual([11,11,12,12,11,11,13,13]);
});

test("candidate inventory refuses three mismatches with only the final bounded PID and kind differences", async () => {
  let reads = 0;
  const ports = {
    async table() {
      const pid = 10 * ++reads;
      const changed = reads % 2 ? 'node /fixture/subagent-supervisor.mjs' : 'node /fixture/intercom/broker.mjs';
      return `1 pi pi\n2 node ${changed} --private\n` + Array.from({length:9},(_,i)=>`${pid+i} pi pi --private\n`).join('');
    },
    uidOf:async()=>123, probe:async()=>({kind:'unknown' as const}),
  };
  const error:unknown = await processEvidence.readRelevantProcesses(123,ports).catch(reason=>reason);
  expect(reads).toBe(6);
  expect(error).toBeInstanceOf(Error);
  const diagnostics = {
    added:{count:10,sample:[{pid:2,kind:'broker'},...[60,61,62,63,64,65,66].map(pid=>({pid,kind:'pi'}))]},
    removed:{count:10,sample:[{pid:2,kind:'supervisor'},...[50,51,52,53,54,55,56].map(pid=>({pid,kind:'pi'}))]},
  };
  expect(error).toMatchObject({message:'process-table-changed',diagnostics,cause:{message:JSON.stringify(diagnostics)}});
  expect(JSON.stringify(error)).not.toContain('--private');
});

test("candidate retries share the first read's deadline and cannot return a late stable table", async () => {
  let reads = 0;
  const ports = {
    table:async()=>++reads === 1 ? '11 pi pi' : '11 node node /fixture/intercom/broker.mjs',
    uidOf:async()=>123, probe:async()=>({kind:'unknown' as const}),
    now:()=>reads === 4 ? 2000 : reads ? 1500 : 0,
  };
  await expect(processEvidence.readRelevantProcesses(123,ports)).rejects.toThrow('process-table-changed');
  expect(reads).toBe(4);
  reads = 0;
  ports.now = ()=>reads >= 2 ? 2000 : 0;
  await expect(processEvidence.readRelevantProcesses(123,ports)).rejects.toThrow('process-table-changed');
  expect(reads).toBe(2);
});

test("a retry stops probing as soon as the shared budget runs out", async () => {
  let reads = 0, probes = 0;
  const ports = {
    table:async()=>++reads === 1 ? '11 pi pi' : '12 pi pi',
    uidOf:async()=>123,
    async probe() { probes++; return {kind:'unknown' as const}; },
    now:()=>probes >= 3 ? 2000 : 0,
  };
  await expect(processEvidence.readRelevantProcesses(123,ports)).rejects.toThrow('process-table-changed');
  expect({reads,probes}).toEqual({reads:3,probes:3});
});

test("candidate inventory keeps failed probes unknown on a retry", async () => {
  let reads = 0;
  const ports = {
    table:async()=>++reads === 1 ? '11 pi pi' : '12 node node /fixture/subagent-supervisor.mjs',
    uidOf:async()=>123, probe:async()=>{throw Error('unreadable');},
  };
  await expect(processEvidence.readRelevantProcesses(123,ports)).resolves.toEqual([{pid:12,kind:'supervisor',birth:null,uid:null}]);
  expect(reads).toBe(4);
});

test("candidate inventory never retries invalid tables", async () => {
  let reads = 0;
  await expect(processEvidence.readRelevantProcesses(123,{
    table:async()=>++reads === 2 ? 'malformed' : '11 pi pi',
    uidOf:async()=>123, probe:async()=>({kind:'unknown'}),
  })).rejects.toThrow('process-table-invalid');
  expect(reads).toBe(2);
});

test("candidate inventory starts over when a child exits during its probe", async () => {
  const child = spawn(process.execPath,['-e','process.stdin.resume()','/fixture/subagent-supervisor.mjs']);
  const closed = once(child,'close');
  onTestFinished(async()=>{child.stdin.end(); await closed;});
  await once(child,'spawn');
  const uid = process.getuid!();
  let reads = 0;
  const result = await processEvidence.readRelevantProcesses(uid,{
    now:()=>0,
    async table() {
      reads++;
      return execFileSync('/bin/ps',['-ww','-p',`${process.pid},${child.pid}`,'-o','pid=,comm=,args='],{encoding:'utf8'});
    },
    async probe(pid) {
      if (pid === child.pid) { child.stdin.end(); await closed; }
      return {kind:'absent'};
    },
    uidOf:async()=>uid,
  });
  expect(child.exitCode).toBe(0);
  expect(reads).toBe(4);
  expect(result).toEqual([]);
});

test("lsof holder fields retain their process association", () => {
  expect('parseLsofHolders' in processEvidence).toBe(true);
  const api = processEvidence as unknown as {parseLsofHolders:(output:string)=>unknown};
  expect(api.parseLsofHolders('p21\0\nn/fixture/project.db\0n/fixture/project.db-wal\0\np22\0n/other.txt\0')).toEqual([
    {pid:21,path:'/fixture/project.db'},{pid:21,path:'/fixture/project.db-wal'},{pid:22,path:'/other.txt'}]);
  expect(()=>api.parseLsofHolders('n/fixture/project.db\0')).toThrow();
  expect(()=>api.parseLsofHolders('p21\0n/fixture/project.db')).toThrow();
  expect(()=>api.parseLsofHolders('p21\0n\0')).toThrow();
});

test("Linux descriptor scanning reads owned processes and refuses missing live fd tables", async () => {
  expect('readProcDescriptors' in processEvidence).toBe(true);
  const root = mkdtempSync(join(tmpdir(),'roster-proc-'));
  onTestFinished(() => rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'123','fd'),{recursive:true});
  writeFileSync(join(root,'123','stat'),procStat(123,'S',44));
  symlinkSync('/fixture/project.db-wal',join(root,'123','fd','5'));
  const api = processEvidence as unknown as {readProcDescriptors:(root:string,uid:number)=>Promise<unknown>};
  expect(await api.readProcDescriptors(root,process.getuid!())).toEqual({rows:[{pid:123,path:'/fixture/project.db-wal'}],exited:[],unknown:[]});
  rmSync(join(root,'123','fd'),{recursive:true});
  expect(await api.readProcDescriptors(root,process.getuid!())).toMatchObject({unknown:[123]});
});

test("database holder evidence includes sidecars and holds on drift", async () => {
  expect('readDatabaseHolders' in processEvidence).toBe(true);
  const api = processEvidence as unknown as {readDatabaseHolders:(uid:number,files:readonly string[],roots:readonly string[],ports:unknown)=>Promise<unknown>};
  const rows = [{pid:21,path:'/fixture/state/project.db-wal'},{pid:21,path:'/fixture/state/project.db-shm'},{pid:22,path:'/other/unrelated.txt'}];
  const ports = {scan:async()=>rows,uidOf:async()=>123,probe:async()=>({kind:'live',startIdentity:'holder-birth',pi:false})};
  expect(await api.readDatabaseHolders(123,['/fixture/state/project.db'],[],ports)).toEqual([
    {pid:21,birth:'holder-birth',path:'/fixture/state/project.db-shm'},{pid:21,birth:'holder-birth',path:'/fixture/state/project.db-wal'}]);
  let calls = 0;
  const changed = {...ports,scan:async()=>++calls === 1 ? rows : []};
  await expect(api.readDatabaseHolders(123,['/fixture/state/project.db'],[],changed)).rejects.toThrow();
  await expect(api.readDatabaseHolders(123,['/fixture/state/project.db'],[],{...ports,probe:async()=>({kind:'unknown'})})).rejects.toThrow();
  expect(await api.readDatabaseHolders(123,['/fixture/state/project.db'],[],{...ports,scan:async()=>[]})).toEqual([]);
  await expect(api.readDatabaseHolders(123,['/fixture/state/project.db'],[],{...ports,scan:async()=>[{pid:21,path:'/fixture/state/project.db-wal (deleted)'}]})).rejects.toThrow();
});

test("detached background work is reported by job ID and age", async () => {
  expect('readScratchActivity' in processEvidence).toBe(true);
  const api = processEvidence as unknown as {readScratchActivity:(session:string,scratch:string,ports:unknown)=>Promise<unknown>};
  const ports = {now:()=>10000,scan:async()=>({blockers:[{id:'job-1'}],complete:true}),mtime:async()=>9000};
  expect(await api.readScratchActivity('session','/fixture/scratch',ports)).toMatchObject({busy:[{session:'session',kind:'write',ageMs:1000}],unknown:0,details:[{session:'session',kind:'write',id:'job-1',ageMs:1000}]});
  expect(await api.readScratchActivity('session','/fixture/scratch',{...ports,scan:async()=>({blockers:[],complete:false})})).toMatchObject({unknown:1});
});

test("project and private scratch activity contributes to the inventory", async () => {
  const roots = ['/fixture/global/scratch','/fixture/project/.spider/scratch','/fixture/private/agent-tmp'];
  const ports = {now:()=>10000,scan:async(_id:string,path:string)=>({blockers:path === roots[2] ? [{id:'private-job'}] : [],complete:true}),mtime:async()=>9000};
  for (const activeRoot of roots) {
    const active = {...ports,scan:async(_id:string,path:string)=>({blockers:path === activeRoot ? [{id:'private-job'}] : [],complete:true})};
    expect(await processEvidence.readScratchActivities('session',roots,active)).toEqual({
      busy:[{session:'session',kind:'write',ageMs:1000}],unknown:0,details:[{session:'session',kind:'write',id:'private-job',ageMs:1000}],
    });
  }
  expect(await processEvidence.readScratchActivities('session',roots,{...ports,scan:async()=>({blockers:[],complete:true})})).toEqual({busy:[],unknown:0,details:[]});
  expect((await processEvidence.readScratchActivities('session',roots,{...ports,scan:async(_id,path)=>{if (path === roots[1]) throw Error('unreadable'); return {blockers:[],complete:true};}})).unknown).toBe(1);
});

test("a replicated run from a different machine cannot make the local owner busy",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"foreign-runs-"));onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,"project.db"),db=openSqliteRaw(file),machine="00000000-0000-4000-8000-000000000001";
  db.exec("CREATE TABLE runs (id TEXT,session_id TEXT,status TEXT,started_at INTEGER,origin_machine TEXT)");
  db.prepare("INSERT INTO runs VALUES (?,?,?,?,?)").run("remote","session","running",9000,"00000000-0000-4000-8000-000000000002"); db.close();
  const ports={machine,now:()=>10000,open:openDiagnosticSnapshot,probe:async()=>({kind:"absent" as const})};
  expect(await processEvidence.readRunActivity("session",[file],ports)).toEqual({busy:[],unknown:0,details:[]});
});

test("foreign run history cannot hide local activity behind the row limit", async () => {
  const dir=mkdtempSync(join(tmpdir(),"foreign-limit-")); onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,"project.db"), db=openSqliteRaw(file), machine="00000000-0000-4000-8000-000000000001";
  db.exec("CREATE TABLE runs (id TEXT,session_id TEXT,status TEXT,started_at INTEGER,origin_machine TEXT)");
  const insert=db.prepare("INSERT INTO runs VALUES (?,?,?,?,?)");
  db.transaction(()=>{ for(let i=0;i<10001;i++) insert.run(`remote-${i}`,"session","done",9000,"00000000-0000-4000-8000-000000000002"); })();
  insert.run("local","session","running",9000,machine); db.close();
  const ports={machine,now:()=>10000,open:openDiagnosticSnapshot,probe:async()=>({kind:"absent" as const})};
  expect(await processEvidence.readRunActivity("session",[file],ports)).toEqual({busy:[{session:"session",kind:"write",ageMs:1000}],unknown:0,details:[{session:"session",kind:"write",id:"local",ageMs:1000}]});
  const writer=openSqliteRaw(file); writer.prepare("INSERT INTO runs VALUES (?,?,?,?,?)").run("bad","session","done",9000,"not-a-machine"); writer.close();
  expect((await processEvidence.readRunActivity("session",[file],ports)).unknown).toBeGreaterThan(0);
});

test("active runs in a private snapshot prevent a quiet inventory", async () => {
  const dir = mkdtempSync(join(tmpdir(),'roster-runs-'));
  onTestFinished(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'project.db'), db = openSqliteRaw(file);
  db.exec('CREATE TABLE runs (id TEXT,session_id TEXT,status TEXT,started_at INTEGER,pid INTEGER,pid_start_time TEXT)');
  db.prepare('INSERT INTO runs VALUES (?,?,?,?,?,?)').run('run-1','session','running',9000,null,null); db.close();
  const digest = () => createHash('sha256').update(readFileSync(file)).digest('hex');
  const before = digest(), ports = {now:()=>10000,open:openDiagnosticSnapshot,probe:async()=>({kind:'absent' as const})};
  expect(await processEvidence.readRunActivity('session',[file],ports)).toEqual({busy:[{session:'session',kind:'write',ageMs:1000}],unknown:0,details:[{session:'session',kind:'write',id:'run-1',ageMs:1000}]});
  expect(digest()).toBe(before);
  const writer = openSqliteRaw(file); writer.prepare('UPDATE runs SET status=?,started_at=?').run('queued',null); writer.close();
  expect(await processEvidence.readRunActivity('session',[file],ports)).toEqual({busy:[],unknown:1,details:[]});
  const unfamiliar = openSqliteRaw(file); unfamiliar.prepare('UPDATE runs SET status=?').run('unfamiliar'); unfamiliar.close();
  expect(await processEvidence.readRunActivity('session',[file],ports)).toEqual({busy:[],unknown:1,details:[]});
  const completed = openSqliteRaw(file); completed.prepare('UPDATE runs SET status=?').run('done'); completed.close();
  expect(await processEvidence.readRunActivity('session',[file],ports)).toEqual({busy:[],unknown:0,details:[]});
  const surviving = openSqliteRaw(file); surviving.prepare('UPDATE runs SET pid=?,pid_start_time=?').run(42,'birth'); surviving.close();
  expect((await processEvidence.readRunActivity('session',[file],{...ports,probe:async()=>({kind:'live' as const,startIdentity:'birth',pi:true})})).unknown).toBe(1);
  expect((await processEvidence.readRunActivity('session',[file],{...ports,probe:async()=>({kind:'live' as const,startIdentity:'replacement',pi:true})})).unknown).toBe(0);
  expect((await processEvidence.readRunActivity('session',[file],{...ports,probe:async()=>({kind:'unknown' as const})})).unknown).toBe(1);
  expect((await processEvidence.readRunActivity('session',[file],ports)).unknown).toBe(0);
  expect((await processEvidence.readRunActivity('session',[file],{...ports,open:()=>{throw Error('unreadable');}})).unknown).toBe(1);
});

test("descendant work is identified by birth and reported with age", async () => {
  expect('readTreeActivity' in processEvidence).toBe(true);
  const api = processEvidence as unknown as {readTreeActivity:(session:string,owner:{pid:number;birth:string},ports:unknown)=>Promise<unknown>};
  const ports = {uid:()=>123,now:()=>10000,uidOf:async()=>123,
    tree:async()=>({descendants:[{pid:12,startIdentity:'child-birth',command:'pi'},{pid:13,startIdentity:'uncertain-birth',command:'node',ancestryVerified:false}],groups:[]}),
    probe:async(pid:number)=>({kind:'live',startIdentity:pid === 11 ? 'owner-birth' : pid === 12 ? 'child-birth' : 'uncertain-birth',pi:true,startedAt:9000})};
  expect(await api.readTreeActivity('session',{pid:11,birth:'owner-birth'},ports)).toMatchObject({busy:[{session:'session',kind:'child',ageMs:1000}],unknown:1,details:[{session:'session',pid:12,birth:'child-birth',kind:'child',ageMs:1000}]});
});

test("resume follows the last entry's branch rather than a sibling or assistant response", () => {
  expect(deployFakes().site.role).toBe("box");
  const dir = mkdtempSync(join(tmpdir(), "roster-"));
  onTestFinished(() => rmSync(dir, {recursive:true,force:true}));
  const file = join(dir,"session.jsonl");
  const rows = [
    {type:"session",version:3,id:piSessionId(1),timestamp:"2026-01-01T00:00:00.000Z",cwd:dir},
    {type:"model_change",id:"a",parentId:null,timestamp:"2026-01-01T00:00:01.000Z",provider:"fixture",modelId:"router"},
    {type:"thinking_level_change",id:"early",parentId:"a",timestamp:"2026-01-01T00:00:01.500Z",thinkingLevel:"low"},
    {type:"thinking_level_change",id:"b",parentId:"early",timestamp:"2026-01-01T00:00:02.000Z",thinkingLevel:"high"},
    {type:"model_change",id:"c",parentId:"b",timestamp:"2026-01-01T00:00:03.000Z",provider:"fixture",modelId:"sibling"},
    {type:"message",id:"d",parentId:"b",timestamp:"2026-01-01T00:00:04.000Z",message:{role:"assistant",provider:"physical",model:"physical-model",content:[],timestamp:1}},
  ];
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n")+"\n",{mode:0o600});
  chmodSync(file,0o644);
  expect(readSelection(file)).toEqual({provider:"fixture",model:"router",thinking:"high"});
  chmodSync(dir,0o775);
  expect(()=>readSelection(file)).toThrow('invalid-session');
  chmodSync(dir,0o755);
  chmodSync(file,0o666);
  expect(()=>readSelection(file)).toThrow('invalid-session');
});

test('pins the stopped transcript only if the saved leaf and bytes remain in its history',()=>{
  const dir=mkdtempSync(join(tmpdir(),'stopped-transcript-'));onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'session.jsonl'),id=piSessionId(1),timestamp='2026-01-01T00:00:00.000Z';
  const rows=[{type:'session',version:3,id,cwd:dir,timestamp},
    {type:'model_change',id:'a',parentId:null,provider:'fixture',modelId:'router',timestamp},
    {type:'thinking_level_change',id:'b',parentId:'a',thinkingLevel:'high',timestamp}];
  const before=rows.map(row=>JSON.stringify(row)).join('\n')+'\n';writeFileSync(file,before,{mode:0o600});
  const prior={leaf:'b',bytes:Buffer.byteLength(before),sha256:createHash('sha256').update(before).digest('hex')};
  const row={file,cwd:dir,provider:'fixture',model:'router',thinking:'high',home:{sessionId:id}} as Parameters<typeof rosterApi.stoppedTranscript>[0];
  appendFileSync(file,JSON.stringify({type:'message',id:'c',parentId:'b',timestamp,message:{role:'user',content:'hi'}})+'\n');
  const pin=rosterApi.stoppedTranscript(row,prior);
  expect(pin).toMatchObject({session:id,leaf:'c',bytes:Buffer.byteLength(readFileSync(file))});
  const replacement=`${file}.next`;writeFileSync(replacement,readFileSync(file,'utf8').replace('router','tamper'),{mode:0o600});renameSync(replacement,file);
  expect(()=>rosterApi.stoppedTranscript(row,prior)).toThrow();
});

test("refuses an incomplete final record", () => {
  const dir = mkdtempSync(join(tmpdir(), "roster-"));
  onTestFinished(() => rmSync(dir, {recursive:true,force:true}));
  const file = join(dir,"session.jsonl");
  writeFileSync(file, [
    {type:"session",version:3,id:piSessionId(1),timestamp:"2026-01-01T00:00:00.000Z",cwd:dir},
    {type:"model_change",id:"a",parentId:null,timestamp:"2026-01-01T00:00:01.000Z",provider:"fixture",modelId:"router"},
    {type:"thinking_level_change",id:"b",parentId:"a",timestamp:"2026-01-01T00:00:02.000Z",thinkingLevel:"high"},
  ].map(row => JSON.stringify(row)).join("\n"),{mode:0o600});
  expect(() => readSelection(file)).toThrow();
});

test("refuses an ambiguous model change", () => {
  const dir = mkdtempSync(join(tmpdir(), "roster-"));
  onTestFinished(() => rmSync(dir, {recursive:true,force:true}));
  const file = join(dir,"session.jsonl");
  const header = JSON.stringify({type:"session",version:3,id:piSessionId(1),timestamp:"2026-01-01T00:00:00.000Z",cwd:dir});
  const duplicate = '{"type":"model_change","id":"a","parentId":null,"timestamp":"2026-01-01T00:00:01.000Z","provider":"fixture","modelId":"first","modelId":"second"}';
  const thinking = JSON.stringify({type:"thinking_level_change",id:"b",parentId:"a",timestamp:"2026-01-01T00:00:02.000Z",thinkingLevel:"high"});
  writeFileSync(file, [header,duplicate,thinking].join("\n")+"\n",{mode:0o600});
  expect(() => readSelection(file)).toThrow();
});

test("refuses a symlinked transcript", () => {
  const dir = mkdtempSync(join(tmpdir(), "roster-"));
  onTestFinished(() => rmSync(dir, {recursive:true,force:true}));
  const file = join(dir,"session.jsonl"), alias = join(dir,"alias.jsonl");
  writeFileSync(file, [
    {type:"session",version:3,id:piSessionId(1),timestamp:"2026-01-01T00:00:00.000Z",cwd:dir},
    {type:"model_change",id:"a",parentId:null,timestamp:"2026-01-01T00:00:01.000Z",provider:"fixture",modelId:"router"},
    {type:"thinking_level_change",id:"b",parentId:"a",timestamp:"2026-01-01T00:00:02.000Z",thinkingLevel:"high"},
  ].map(row => JSON.stringify(row)).join("\n")+"\n",{mode:0o600});
  symlinkSync(file,alias);
  expect(() => readSelection(alias)).toThrow();
});

test("refuses an unsafe provider from a transcript", () => {
  const dir = mkdtempSync(join(tmpdir(), "roster-"));
  onTestFinished(() => rmSync(dir, {recursive:true,force:true}));
  const file = join(dir,"session.jsonl");
  writeFileSync(file, [
    {type:"session",version:3,id:piSessionId(1),timestamp:"2026-01-01T00:00:00.000Z",cwd:dir},
    {type:"model_change",id:"a",parentId:null,timestamp:"2026-01-01T00:00:01.000Z",provider:"bad\nprovider",modelId:"router"},
    {type:"thinking_level_change",id:"b",parentId:"a",timestamp:"2026-01-01T00:00:02.000Z",thinkingLevel:"high"},
  ].map(row => JSON.stringify(row)).join("\n")+"\n",{mode:0o600});
  expect(() => readSelection(file)).toThrow();
});

test("shell PID is not the Pi owner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "roster-"));
  onTestFinished(() => { observation.read.mockReset(); rmSync(dir,{recursive:true,force:true}); });
  const sessionId = piSessionId(1), run = "00000000-0000-4000-8000-000000000003";
  const action = "a".repeat(64), file = join(dir,"session.jsonl"), site = {...deployFakes().site,root:dir,agentDir:dir,runDir:join(dir,"runs")};
  const inputFrom = {run,action,slot:"in"}, rosterAt = {run,action,slot:"act"};
  const from = {external:inputFrom,writers:rosterAt};
  mkdirSync(join(site.runDir,run,action,"in"),{recursive:true,mode:0o700});
  mkdirSync(join(site.runDir,run,action,"act"),{mode:0o700});
  writeFileSync(file, [
    {type:"session",version:3,id:sessionId,timestamp:"2026-01-01T00:00:00.000Z",cwd:dir},
    {type:"model_change",id:"a",parentId:null,timestamp:"2026-01-01T00:00:01.000Z",provider:"fixture",modelId:"router"},
    {type:"thinking_level_change",id:"b",parentId:"a",timestamp:"2026-01-01T00:00:02.000Z",thinkingLevel:"high"},
  ].map(row => JSON.stringify(row)).join("\n")+"\n",{mode:0o600});
  const bytes = Buffer.from("{}"), external = {name:"external.json",sha256:createHash("sha256").update(bytes).digest("hex"),bytes:bytes.length};
  writeFileSync(join(site.runDir,run,action,"in",external.name),bytes,{mode:0o600});
  const home = {sessionId,machine:site.machine,epoch:1,owner:{pid:11,birth:"pi-birth"},role:"ordinary",build:"abcdef0@2026-01-01T00:00:00.000Z v1.0.0"};
  const snapshot = {boot:"boot",uid:process.getuid!(),jobs:[],busy:[] as {session:string;kind:'child'|'write';ageMs:number}[],details:[] as ({session:string;pid:number;birth:string;kind:'child';ageMs:number}|{session:string;id:string;kind:'write';ageMs:number})[],auxiliaries:[] as {pid:number;birth:string;uid:number;kind:'broker'|'supervisor'|'pi'}[],holders:[] as {pid:number;birth:string;path:string}[],unknown:0,absent:[] as {pid:number;birth:string}[],rows:[{
    presence:{version:1,sessionId,pid:11,startIdentity:"pi-birth",sessionFile:file,sessionName:null,kind:"top-level",hcAddress:"core:terminal",mode:"tui",extensionArguments:[],build:{sha:"abcdef0",builtAt:"2026-01-01T00:00:00.000Z",version:"1.0.0",dirty:false},selection:{provider:"fixture",model:"router",thinking:"high"},turn:{active:false,since:1,seq:7,renewedAt:100} as {active:boolean;since:number;seq:number;renewedAt:number}|undefined},
    lock:{identity:{pid:11,startIdentity:"pi-birth"},bootId:"boot",pendingOperationId:null,pendingFile:null,pendingCoreId:null,operationId:null},
    process:{kind:"live",pid:11,birth:"pi-birth",uid:process.getuid!(),pi:true,executable:'/fixture/node'},
    terminal:{id:"terminal",address:"core:terminal",core:"core",createdAt:100,pid:10,birth:"shell-birth",cwd:dir,placement:{space:'space-1',tab:'tab-2'},members:[{pid:11,birth:"pi-birth"}]},home,turn:{kind:"idle",ageMs:0},
  }]};
  const api = processEvidence as unknown as {observeKnownProcesses:(target:typeof site,rows:readonly unknown[],sources:unknown)=>Promise<{rows:unknown[];unknown:number;busy:unknown[];details:unknown[]}>};
  const sources = {identity:async()=>({machineId:site.machine,role:site.role}),boot:async()=> 'boot',uid:()=>process.getuid!(),jobs:async()=>[],
    presence:async()=>[snapshot.rows[0].presence],locks:async()=>[{sessionId,identity:{pid:11,startIdentity:'pi-birth'},bootId:'boot'}],pending:async()=>[],candidates:async()=>[],feed:async()=>0,
    inspect:async()=>snapshot.rows[0].lock,probe:async()=>({kind:'live',startIdentity:'pi-birth',pi:true}),uidOf:async()=>process.getuid!(),executable:async()=>'/fixture/node',
    terminal:async()=>snapshot.rows[0].terminal,home:async()=>home,holders:async()=>[],activity:async()=>({busy:[],unknown:0,details:[]})};
  const joined = await api.observeKnownProcesses(site,[],sources);
  expect(joined.rows).toMatchObject([{presence:{sessionId},process:{pid:11,birth:'pi-birth',executable:'/fixture/node'},lock:{bootId:'boot'},home:{sessionId}}]);
  expect(joined.unknown).toBe(1); // Other writer sources are still unproved.
  const feedPorts = {list:async()=>[{session:sessionId,pid:11,birth:'pi-birth',generation:'generation'}],uidOf:async()=>process.getuid!(),probe:async()=>({kind:'live' as const,startIdentity:'pi-birth',pi:true})};
  const feedJoin = await api.observeKnownProcesses(site,[],{...sources,feed:(root:string,uid:number)=>processEvidence.readFeedWriters(root,uid,feedPorts)});
  expect(feedJoin.unknown).toBe(2);
  const pendingJoin = await api.observeKnownProcesses(site,[],{...sources,pending:async()=>[{sessionId,operationId:'launch'}]});
  expect(pendingJoin.unknown).toBe(2);
  const holderJoin = await api.observeKnownProcesses(site,[],{...sources,holders:async()=>[{pid:99,birth:'holder-birth',path:'/fixture/project.db-wal'}]});
  expect(holderJoin.unknown).toBe(2);
  const orphan = await api.observeKnownProcesses(site,[],{...sources,candidates:async()=>[{pid:99,birth:'orphan-birth',uid:process.getuid!(),kind:'pi'}]});
  expect(orphan.unknown).toBe(2);
  expect(orphan).toMatchObject({unknownWriters:[{kind:'inventory-incomplete'},{kind:'pi',pid:99,birth:'orphan-birth'}]});
  const detached = await api.observeKnownProcesses(site,[],{...sources,candidates:async()=>[{pid:98,birth:'supervisor-birth',uid:process.getuid!(),kind:'supervisor'}]});
  expect(detached.unknown).toBe(2);
  const surviving = await api.observeKnownProcesses(site,[],{...sources,presence:async()=>[],locks:async()=>[],candidates:async()=>[{pid:97,birth:'broker-birth',uid:process.getuid!(),kind:'broker'}]});
  expect(surviving.unknown).toBe(2);
  const unrelatedBroker = await api.observeKnownProcesses(site,[],{...sources,candidates:async()=>[{pid:97,birth:'broker-birth',uid:process.getuid!(),kind:'broker'}]});
  expect(unrelatedBroker.unknown).toBe(2);
  const childSources = {...sources,activity:async()=>({busy:[{session:sessionId,kind:'child',ageMs:123}],unknown:0,details:[{session:sessionId,pid:12,birth:'child-birth',kind:'child',ageMs:123}]})};
  const childJoin = await api.observeKnownProcesses(site,[],childSources);
  expect(childJoin.busy).toEqual([{session:sessionId,kind:'child',ageMs:123}]);
  expect(childJoin.details).toEqual([{session:sessionId,pid:12,birth:'child-birth',kind:'child',ageMs:123}]);
  let renewalReads = 0;
  const renewedPresence = {...sources,presence:async()=>++renewalReads === 1 ? [snapshot.rows[0].presence] : [{...snapshot.rows[0].presence,turn:{...snapshot.rows[0].presence.turn!,renewedAt:101}}]};
  const renewedJoin = await api.observeKnownProcesses(site,[],renewedPresence);
  expect(renewedJoin.rows).toMatchObject([{presence:{turn:{seq:7,renewedAt:101}}}]);
  expect(renewedJoin.unknown).toBe(1);
  for (const drift of [{seq:8},{since:2}]) {
    const before = snapshot.rows[0].presence;
    let reads = 0;
    const changed = await api.observeKnownProcesses(site,[],{...sources,presence:async()=>
      ++reads === 1 ? [before] : [{...before,turn:{...before.turn,...drift}}]});
    expect(changed.rows).toEqual([]);
    expect(changed.unknown).toBeGreaterThan(1);
  }
  let presenceReads = 0;
  const changedPresence = {...sources,presence:async()=>++presenceReads === 1 ? [snapshot.rows[0].presence] : [{...snapshot.rows[0].presence,selection:{provider:'fixture',model:'other',thinking:'high'}}]};
  const changedJoin = await api.observeKnownProcesses(site,[],changedPresence);
  expect(changedJoin.rows).toEqual([]);
  expect(changedJoin.unknown).toBeGreaterThan(1);
  observation.read.mockResolvedValue(changedJoin);
  await expect(captureRoster(site,external,inputFrom,rosterAt,null,'compatible')).rejects.toThrow();
  observation.read.mockResolvedValue(snapshot);
  snapshot.unknown = 1;
  await expect(captureRoster(site,external,inputFrom,rosterAt,null, 'migration')).rejects.toThrow("invalid-session");
  const compatibleRoster = await captureRoster(site,external,inputFrom,rosterAt,null,'compatible');
  expect(compatibleRoster).toMatchObject({strictness:'compatible'});
  expect(JSON.parse(readFileSync(join(site.runDir,run,action,'act',compatibleRoster.writers.name),'utf8'))).toMatchObject({unknown:1});
  await expect(assertQuiet(site,compatibleRoster,{external:inputFrom,writers:rosterAt},rosterAt,'compatible')).rejects.toThrow('not-quiet');
  observation.read.mockResolvedValueOnce({...snapshot,rows:[snapshot.rows[0],snapshot.rows[0]]});
  expect((await census(site,compatibleRoster,from,rosterAt,'compatible')).valid).toBe(false);
  snapshot.rows[0].presence.turn!.active = true;
  const active = await census(site,compatibleRoster,from,rosterAt,'compatible');
  expect(active).toMatchObject({valid:true,homes:[{owner:home.owner}],turns:[{state:'busy'}]});
  await expect(assertQuiet(site,compatibleRoster,from,rosterAt,'compatible')).rejects.toThrow('not-quiet');
  snapshot.rows[0].presence.turn!.active = false;
  snapshot.unknown = 0;
  await expect(assertQuiet(site,compatibleRoster,{external:inputFrom,writers:rosterAt},rosterAt,'migration')).rejects.toThrow('not-quiet');
  const relabeled = await census(site,compatibleRoster,{external:inputFrom,writers:rosterAt},rosterAt,'migration');
  expect(relabeled.valid).toBe(false);
  expect(() => rosterApi.requireMigrationQuiet(relabeled)).toThrow();
  const captured = captureRoster(site,external,inputFrom,rosterAt,null, 'migration');
  await expect(captured).resolves.toMatchObject({sessions:[{terminal:'terminal',placement:{space:'space-1',tab:'tab-2'}}]});
  const roster = await captured;
  expect(roster.sessions[0]?.home.owner?.pid).toBe(11);
  expect(roster.sessions[0].launcher).toBe("herdr-shell-child");
  expect(roster.turns?.[0]).toMatchObject({session:sessionId,state:'idle',seq:7,renewedAt:100,ageMs:expect.any(Number)});
  snapshot.busy.push({session:sessionId,kind:'child',ageMs:123});
  snapshot.details.push({session:sessionId,kind:'child',pid:97,birth:'broker-birth',ageMs:123});
  snapshot.auxiliaries.push({pid:97,birth:'broker-birth',uid:process.getuid!(),kind:'broker'});
  const brokerRoster = await captureRoster(site,external,inputFrom,rosterAt,null,'compatible');
  snapshot.busy = []; snapshot.details = []; snapshot.auxiliaries = [];
  snapshot.rows[0].terminal.members = [];
  const nextAction = 'b'.repeat(64);
  mkdirSync(join(site.runDir,run,nextAction,"act"),{recursive:true,mode:0o700});
  const wrongFrom = {run,action:nextAction,slot:"act"};
  const roots = ['/fixture/project/.spider/scratch','/fixture/private/agent-tmp'];
  const scan = {now:()=>10000,scan:async(_id:string,path:string)=>({blockers:path === roots[1] ? [{id:'private-job'}] : [],complete:true}),mtime:async()=>9000};
  const withScratch = await api.observeKnownProcesses(site,[],{...sources,activity:async()=>processEvidence.readScratchActivities(sessionId,roots,scan)});
  observation.read.mockResolvedValue(withScratch);
  const scratchCensus = await census(site,roster,from,wrongFrom, 'migration');
  expect(scratchCensus.unknown).toBe(1);
  expect(scratchCensus.busy).toEqual([{session:sessionId,kind:'write',ageMs:1000}]);
  const withoutScratch = await api.observeKnownProcesses(site,[],{...sources,activity:async()=>processEvidence.readScratchActivities(sessionId,roots,{...scan,scan:async()=>({blockers:[],complete:true})})});
  observation.read.mockResolvedValue(withoutScratch);
  const cleanScratch = await census(site,roster,from,wrongFrom, 'migration');
  expect(cleanScratch.unknown).toBe(1);
  expect(cleanScratch.busy).toEqual([]);
  const runFile = join(dir,'runs.db'), runDb = openSqliteRaw(runFile);
  runDb.exec('CREATE TABLE runs (id TEXT,session_id TEXT,status TEXT,started_at INTEGER)');
  runDb.prepare('INSERT INTO runs VALUES (?,?,?,?)').run('run-1',sessionId,'running',9000); runDb.close();
  const runPorts = {now:()=>10000,open:openDiagnosticSnapshot,probe:async()=>({kind:'absent' as const})};
  const runSources = {...sources,activity:async()=>processEvidence.readRunActivity(sessionId,[runFile],runPorts)};
  observation.read.mockResolvedValue(await api.observeKnownProcesses(site,[],runSources));
  const runCensus = await census(site,roster,from,wrongFrom, 'migration');
  expect(runCensus.unknown).toBe(1);
  expect(runCensus.busy).toEqual([{session:sessionId,kind:'write',ageMs:1000}]);
  const completedRun = openSqliteRaw(runFile); completedRun.prepare('UPDATE runs SET status=?').run('done'); completedRun.close();
  observation.read.mockResolvedValue(await api.observeKnownProcesses(site,[],runSources));
  const noRunCensus = await census(site,roster,from,wrongFrom, 'migration');
  expect(noRunCensus.unknown).toBe(1);
  expect(noRunCensus.busy).toEqual([]);
  observation.read.mockResolvedValue(snapshot);
  await expect(captureRoster(site,external,wrongFrom,rosterAt,null, 'migration')).rejects.toThrow();
  expect((await census(site,roster,{...from,writers:wrongFrom},wrongFrom, 'migration')).unknown).toBe(1);
  snapshot.unknown = 1;
  const uncertain = await census(site,roster,from,wrongFrom, 'migration');
  const output = join(site.runDir,run,nextAction,"act");
  expect(uncertain.unknown).toBe(1);
  expect(JSON.parse(readFileSync(join(output,uncertain.writers.name),'utf8')).final).toEqual([]);
  await expect(assertQuiet(site,roster,from,wrongFrom, 'migration')).rejects.toThrow('not-quiet');
  const quiet = readdirSync(output).filter(name => name.startsWith('quiet-'));
  expect(quiet).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(output,quiet[0]),'utf8')).quiet).toBe(false);
  snapshot.unknown = 0;
  const afterReparent = await census(site,roster,from,wrongFrom, 'migration');
  expect(afterReparent.unknown).toBe(0);
  snapshot.rows[0].process.executable = '/fixture/other-node';
  expect((await census(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration')).unknown).toBe(1);
  snapshot.rows[0].process.executable = '/fixture/node';
  snapshot.auxiliaries.push({pid:97,birth:'broker-birth',uid:process.getuid!(),kind:'broker'});
  const withBroker = await census(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(JSON.parse(readFileSync(join(site.runDir,run,nextAction,"act",withBroker.writers.name),'utf8')).auxiliaries).toEqual(snapshot.auxiliaries);
  snapshot.auxiliaries = [];
  snapshot.holders.push({pid:11,birth:'pi-birth',path:'/fixture/project.db-wal'});
  const withHolder = await census(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(JSON.parse(readFileSync(join(site.runDir,run,nextAction,"act",withHolder.writers.name),'utf8')).holders).toEqual(snapshot.holders);
  snapshot.holders = [];
  snapshot.busy.push({session:sessionId,kind:'write',ageMs:456});
  snapshot.details.push({session:sessionId,id:'job-1',kind:'write',ageMs:456});
  const activeWrite = await census(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(activeWrite.busy).toEqual([{session:sessionId,kind:'write',ageMs:456}]);
  expect(JSON.parse(readFileSync(join(site.runDir,run,nextAction,"act",activeWrite.writers.name),'utf8')).details).toEqual(snapshot.details);
  snapshot.busy = []; snapshot.details = [];
  snapshot.busy.push({session:sessionId,kind:'child',ageMs:123});
  snapshot.details.push({session:sessionId,pid:12,birth:'child-birth',kind:'child',ageMs:123});
  const activeChild = await census(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(activeChild.busy).toEqual([{session:sessionId,kind:'child',ageMs:123}]);
  expect(JSON.parse(readFileSync(join(site.runDir,run,nextAction,"act",activeChild.writers.name),'utf8')).details).toEqual(snapshot.details);
  await expect(assertQuiet(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration')).rejects.toThrow();
  snapshot.busy = []; snapshot.details = [];
  const migrationQuiet = await assertQuiet(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(migrationQuiet.strictness).toBe('migration');
  const liveMigration = await census(site,roster,from,{run,action:nextAction,slot:'act'},'migration');
  expect(() => rosterApi.requireMigrationQuiet(liveMigration)).toThrow();
  snapshot.rows[0].presence.turn = {active:false,since:1,seq:7,renewedAt:0};
  await expect(assertQuiet(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration')).rejects.toThrow();
  snapshot.rows[0].presence.turn = {active:true,since:1,seq:8,renewedAt:0};
  const busy = await census(site,roster,from,rosterAt, 'migration');
  expect(busy.turns[0]).toMatchObject({session:sessionId,state:'busy',seq:8,ageMs:expect.any(Number)});
  await expect(assertQuiet(site,roster,from,rosterAt, 'migration')).rejects.toThrow();
  snapshot.rows[0].presence.turn = undefined;
  const missing = await census(site,roster,from,rosterAt, 'migration');
  expect(missing.turns[0]).toMatchObject({session:sessionId,state:'unknown',seq:null,renewedAt:null,ageMs:null});
  expect(missing.unknown).toBe(1);
  snapshot.rows[0].presence.turn = {active:false,since:1,seq:9,renewedAt:Number.MAX_SAFE_INTEGER};
  const future = await census(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(future.turns[0].state).toBe('unknown');
  expect(future.unknown).toBe(1);
  snapshot.rows[0].presence.turn = {active:false,since:1,seq:9,renewedAt:200};
  const changed = await census(site,roster,from,rosterAt, 'migration');
  expect(changed.turns[0].seq).not.toBe(afterReparent.turns[0].seq);
  const row = snapshot.rows[0];
  snapshot.rows = [];
  observation.read.mockResolvedValueOnce({...snapshot,absent:[{pid:11,birth:'different'}]});
  expect((await census(site,roster,from,wrongFrom,'compatible')).homes[0].owner).toEqual(home.owner);
  snapshot.absent.push({pid:11,birth:'pi-birth'});
  snapshot.boot = 'new-boot';
  const rebooted = await census(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(rebooted.unknown).toBe(1);
  expect(rebooted.homes[0].owner).not.toBeNull();
  snapshot.boot = 'boot';
  const secondId = piSessionId(5), secondFile = join(dir,'second.jsonl');
  writeFileSync(secondFile,readFileSync(file,'utf8').replace(sessionId,secondId),{mode:0o600});
  row.terminal.members = [{pid:11,birth:'pi-birth'}];
  const second = structuredClone(row);
  second.presence.sessionId = secondId; second.presence.sessionFile = secondFile; second.presence.pid = 21; second.presence.startIdentity = 'second-birth'; second.presence.hcAddress = 'core:terminal2';
  second.lock.identity = {pid:21,startIdentity:'second-birth'}; second.process.pid = 21; second.process.birth = 'second-birth';
  second.terminal.id = 'terminal2'; second.terminal.address = 'core:terminal2'; second.terminal.pid = 20; second.terminal.birth = 'second-shell'; second.terminal.members = [{pid:21,birth:'second-birth'}];
  second.home = {...home,sessionId:secondId,owner:{pid:21,birth:'second-birth'}};
  snapshot.rows = [row,second]; snapshot.absent = [];
  const twoRoster = await captureRoster(site,external,inputFrom,rosterAt,null, 'migration');
  snapshot.rows = [second]; snapshot.absent = [{pid:11,birth:'pi-birth'}];
  snapshot.busy = [{session:secondId,kind:'write',ageMs:123}]; snapshot.details = [{session:secondId,kind:'write',id:'other-job',ageMs:123}];
  const otherBusy = await census(site,twoRoster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(otherBusy.unknown).toBe(0);
  expect(JSON.parse(readFileSync(join(site.runDir,run,nextAction,"act",otherBusy.writers.name),'utf8')).final).toEqual([]);
  snapshot.rows = []; snapshot.busy = []; snapshot.details = []; row.terminal.members = [];
  appendFileSync(file,JSON.stringify({type:'message',id:'drained',parentId:'b',timestamp:'2026-01-01T00:00:03.000Z',message:{role:'assistant',provider:'physical',model:'other',stopReason:'stop',content:[]}})+'\n');
  const detachedSources = {...sources,presence:async()=>[],locks:async()=>[],probe:async()=>({kind:'absent'}),
    detached:async()=>processEvidence.readScratchActivities(sessionId,roots,scan)};
  observation.read.mockResolvedValue(await api.observeKnownProcesses(site,roster.sessions,detachedSources));
  const detachedCensus = await census(site,roster,from,wrongFrom, 'migration');
  expect(detachedCensus.unknown).toBe(1);
  expect(detachedCensus.busy).toEqual([{session:sessionId,kind:'write',ageMs:1000}]);
  expect(JSON.parse(readFileSync(join(output,detachedCensus.writers.name),'utf8')).final).toEqual([]);
  observation.read.mockResolvedValue(snapshot);
  snapshot.busy.push({session:sessionId,kind:'child',ageMs:123});
  snapshot.details.push({session:sessionId,pid:12,birth:'child-birth',kind:'child',ageMs:123});
  const stoppedBusy = await census(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(stoppedBusy.homes[0].owner).toBeNull();
  expect(stoppedBusy.busy).toEqual([{session:sessionId,kind:'child',ageMs:123}]);
  expect(JSON.parse(readFileSync(join(site.runDir,run,nextAction,"act",stoppedBusy.writers.name),'utf8')).final).toEqual([]);
  snapshot.busy.push({session:sessionId,kind:'write',ageMs:99});
  snapshot.details.push({session:sessionId,id:'job',kind:'write',ageMs:99});
  const compatibleBusy = await census(site,roster,from,{run,action:nextAction,slot:'act'},'compatible');
  expect(compatibleBusy.busy).toEqual(snapshot.busy);
  expect(JSON.parse(readFileSync(join(output,compatibleBusy.writers.name),'utf8')).final).toHaveLength(1);
  const quietWithActivity = await assertQuiet(site,roster,from,wrongFrom,'compatible');
  expect(quietWithActivity.strictness).toBe('compatible');
  expect(JSON.parse(readFileSync(join(output,quietWithActivity.writers.name),'utf8'))).toMatchObject({busy:snapshot.busy,details:snapshot.details});
  snapshot.busy = []; snapshot.details = [];
  const stopped = await census(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(stopped.homes).toEqual([{...home,owner:null}]);
  expect(stopped.unknown).toBe(0);
  observation.read.mockResolvedValue({...snapshot,absent:[],unknown:1});
  await expect(assertQuiet(site,roster,from,{run,action:nextAction,slot:'act'},'compatible')).rejects.toThrow('not-quiet');
  observation.read.mockResolvedValue(snapshot);
  expect(() => rosterApi.requireMigrationQuiet(stopped)).not.toThrow();
  expect(() => rosterApi.requireMigrationQuiet({...stopped,strictness:'compatible'})).toThrow('migration-quiet-required');
  expect(() => rosterApi.requireMigrationQuiet({...stopped,homes:roster.sessions.map(s=>s.home)})).toThrow('migration-quiet-required');
  expect(() => rosterApi.requireMigrationQuiet({...stopped,turns:[{...stopped.turns[0],state:'busy'}]})).toThrow('migration-quiet-required');
  observation.read.mockResolvedValue({...snapshot,unknown:1});
  const sentinel = await census(site,roster,from,{run,action:nextAction,slot:'act'},'migration');
  expect(sentinel.unknown).toBe(1);
  expect(() => rosterApi.requireMigrationQuiet(sentinel)).toThrow();
  await expect(assertQuiet(site,roster,from,{run,action:nextAction,slot:'act'},'migration')).rejects.toThrow();
  observation.read.mockResolvedValue({...snapshot,unknown:2,auxiliaries:[{pid:97,birth:'broker-birth',uid:process.getuid!(),kind:'broker'}]});
  await expect(assertQuiet(site,brokerRoster,from,{run,action:nextAction,slot:'act'},'compatible')).rejects.toThrow('not-quiet');
  observation.read.mockResolvedValue({...snapshot,unknown:2,auxiliaries:[{pid:97,birth:'replacement',uid:process.getuid!(),kind:'broker'}]});
  await expect(assertQuiet(site,brokerRoster,from,{run,action:nextAction,slot:'act'},'compatible')).resolves.toMatchObject({strictness:'compatible'});
  observation.read.mockResolvedValue({...snapshot,unknown:2,rows:[{...row,presence:{...row.presence,sessionId:piSessionId(4),pid:99,startIdentity:'extra-birth'},process:{...row.process,pid:99,birth:'extra-birth'}}]});
  const compatible = await census(site,roster,from,{run,action:nextAction,slot:'act'},'compatible');
  expect(compatible.strictness).toBe('compatible');
  expect(compatible.unknown).toBeGreaterThan(0);
  expect(JSON.parse(readFileSync(join(output,compatible.writers.name),'utf8'))).toMatchObject({unknown:3,unknownSessions:[piSessionId(4)],unknownWriters:[{kind:'presence',session:piSessionId(4),pid:99,birth:'extra-birth'}]});
  const compatibleQuiet = await assertQuiet(site,roster,from,{run,action:nextAction,slot:'act'},'compatible');
  expect(compatibleQuiet.strictness).toBe('compatible');
  expect(() => rosterApi.requireMigrationQuiet(compatible)).toThrow();
  observation.read.mockResolvedValue(snapshot);
  const evidence = JSON.parse(readFileSync(join(site.runDir,run,nextAction,"act",stopped.writers.name),'utf8'));
  expect(evidence.final).toEqual([{session:sessionId,leaf:'drained',bytes:readFileSync(file).length,sha256:createHash('sha256').update(readFileSync(file)).digest('hex')}]);
  snapshot.auxiliaries.push({pid:97,birth:'broker-birth',uid:process.getuid!(),kind:'broker'});
  const brokerLeft = await census(site,roster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(brokerLeft.unknown).toBe(1);
  expect(brokerLeft.homes[0].owner).toBeNull();
  expect(JSON.parse(readFileSync(join(site.runDir,run,nextAction,"act",brokerLeft.writers.name),'utf8')).final).toEqual([]);
  snapshot.auxiliaries = [];
  snapshot.rows.push({...row,presence:{...row.presence,sessionId:piSessionId(4)}});
  const extra = await census(site,roster,from,rosterAt, 'migration');
  expect(extra.homes).toEqual([{...home,owner:null}]);
  expect(extra.unknown).toBe(1);
  row.terminal.members = [{pid:11,birth:'pi-birth'}];
  observation.read.mockResolvedValue({...snapshot,absent:[],rows:[{...row,presence:{...row.presence,selection:undefined}}]});
  await expect(captureRoster(site,external,inputFrom,rosterAt,null, 'migration')).resolves.toMatchObject({sessions:[{provider:'fixture',model:'router',thinking:'high'}]});
  observation.read.mockResolvedValue({...snapshot,absent:[],rows:[{...row,presence:{...row.presence,selection:{provider:'fixture',model:'other',thinking:'high'}}}]});
  await expect(captureRoster(site,external,inputFrom,rosterAt,null, 'migration')).rejects.toThrow();
  observation.read.mockResolvedValue({...snapshot,absent:[],rows:[{...row,presence:{...row.presence,extensionArguments:['--extension','/fixture/extension.js']}}]});
  await expect(captureRoster(site,external,inputFrom,rosterAt,null, 'migration')).rejects.toThrow();
  observation.read.mockResolvedValue({...snapshot,absent:[],rows:[{...row,presence:{...row.presence,mode:'rpc'}}]});
  await expect(captureRoster(site,external,inputFrom,rosterAt,null, 'migration')).rejects.toThrow();
  observation.read.mockResolvedValue({...snapshot,absent:[],rows:[{...row,lock:null}]});
  await expect(captureRoster(site,external,inputFrom,rosterAt,null, 'migration')).rejects.toThrow();
  observation.read.mockResolvedValue({...snapshot,absent:[],rows:[row,row]});
  await expect(captureRoster(site,external,inputFrom,rosterAt,null, 'migration')).rejects.toThrow();
  observation.read.mockResolvedValue({...snapshot,absent:[],rows:[row]});
  await expect(captureRoster(site,external,inputFrom,rosterAt,sessionId, 'migration')).rejects.toThrow();
  const hub = {...site,role:'hub' as const};
  await expect(captureRoster(hub,external,inputFrom,rosterAt,null, 'migration')).rejects.toThrow();
  await expect(captureRoster(hub,external,inputFrom,rosterAt,piSessionId(99), 'migration')).rejects.toThrow();
  observation.read.mockResolvedValue({...snapshot,absent:[],rows:[{...row,presence:{...row.presence,kind:'child'}}]});
  await expect(captureRoster(hub,external,inputFrom,rosterAt,sessionId, 'migration')).rejects.toThrow();
  observation.read.mockResolvedValue({...snapshot,absent:[],rows:[{...row,process:{kind:'absent'}}]});
  await expect(captureRoster(hub,external,inputFrom,rosterAt,sessionId, 'migration')).rejects.toThrow();
  observation.read.mockResolvedValue({...snapshot,absent:[],rows:[row]});
  const hubRoster = await captureRoster(hub,external,inputFrom,rosterAt,sessionId, 'migration');
  expect(hubRoster.sessions[0].home.role).toBe('controller');
  const hubCensus = await census(hub,hubRoster,from,{run,action:nextAction,slot:"act"}, 'migration');
  expect(hubCensus.unknown).toBe(0);
  expect(hubCensus.homes[0].role).toBe('controller');
  await expect(assertQuiet(hub,hubRoster,from,{run,action:nextAction,slot:"act"}, 'migration')).resolves.toMatchObject({strictness:'migration'});
  appendFileSync(file,JSON.stringify({type:'message',id:'sibling',parentId:'b',timestamp:'2026-01-01T00:00:04.000Z',message:{role:'assistant',content:[]}})+'\n');
  await expect(assertQuiet(hub,hubRoster,from,{run,action:nextAction,slot:"act"}, 'migration')).rejects.toThrow();
  expect((await census(hub,hubRoster,from,{run,action:nextAction,slot:"act"}, 'migration')).unknown).toBe(1);
});

function selectionCaptureFixture(mode:'none'|'matching'|'different', live:boolean) {
  const dir = mkdtempSync(join(tmpdir(),'roster-selection-'));
  onTestFinished(() => {observation.read.mockReset(); rmSync(dir,{recursive:true,force:true});});
  const sessionId = piSessionId(1), run = '00000000-0000-4000-8000-000000000003', action = 'a'.repeat(64);
  const site = {...deployFakes().site,root:dir,agentDir:dir,runDir:join(dir,'runs')}, file = join(dir,'session.jsonl');
  const from = {run,action,slot:'in'}, at = {run,action,slot:'act'};
  mkdirSync(join(site.runDir,run,action,'in'),{recursive:true,mode:0o700}); mkdirSync(join(site.runDir,run,action,'act'),{mode:0o700});
  const header = {type:'session',version:3,id:sessionId,timestamp:'2026-01-01T00:00:00.000Z',cwd:dir};
  const entries = mode === 'none' ? [] : [
    {type:'model_change',id:'a',parentId:null,timestamp:'2026-01-01T00:00:01.000Z',provider:'virtual',modelId:mode === 'matching' ? 'router/model' : 'different'},
    {type:'thinking_level_change',id:'b',parentId:'a',timestamp:'2026-01-01T00:00:02.000Z',thinkingLevel:'high'},
  ];
  const leaf = {type:'message',id:'leaf',parentId:mode === 'none' ? null : 'b',timestamp:'2026-01-01T00:00:03.000Z',message:{role:'assistant',provider:'physical',model:'physical',content:[],timestamp:1}};
  writeFileSync(file,[header,...entries,leaf].map(row=>JSON.stringify(row)).join('\n')+'\n',{mode:0o600});
  const bytes = Buffer.from('{}'), external = {name:'external.json',sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length};
  writeFileSync(join(site.runDir,run,action,'in',external.name),bytes,{mode:0o600});
  const selection = {provider:'virtual',model:'router/model',thinking:'high'};
  const owner = {pid:11,birth:'pi-birth'}, build = {sha:'abcdef0',builtAt:'2026-01-01T00:00:00.000Z',version:'1.0.0',dirty:false};
  const home = {sessionId,machine:site.machine,epoch:1,owner,role:'ordinary',build:'abcdef0@2026-01-01T00:00:00.000Z v1.0.0'};
  const snapshot = {boot:'boot',uid:process.getuid!(),jobs:[],busy:[],details:[],auxiliaries:[],holders:[],unknown:0,absent:[],rows:[{
    presence:{version:1,sessionId,pid:11,startIdentity:'pi-birth',sessionFile:file,sessionName:null,kind:'top-level',hcAddress:'terminal',mode:'tui',extensionArguments:[],build,...(live?{selection}:{})},
    lock:{identity:{pid:11,startIdentity:'pi-birth'},bootId:'boot',pendingOperationId:null,operationId:null},
    process:{kind:'live',pid:11,birth:'pi-birth',uid:process.getuid!(),pi:true,executable:'/fixture/node'},
    terminal:{id:'terminal',address:'terminal',core:'core',createdAt:100,pid:11,birth:'pi-birth',cwd:dir,members:[]},home,
  }]};
  observation.read.mockResolvedValue(snapshot);
  return {site,external,from,at,selection,sessionId,run,action,file,snapshot,owner};
}

test('capture uses live router selection when the transcript has no selection and still pins the leaf', async () => {
  const f = selectionCaptureFixture('none',true);
  const result = await captureRoster(f.site,f.external,f.from,f.at,null,'compatible');
  expect(result.sessions[0]).toMatchObject(f.selection);
  const evidence = JSON.parse(readFileSync(join(f.site.runDir,f.run,f.action,'act',result.writers.name),'utf8'));
  expect(evidence.sessions).toMatchObject([{session:f.sessionId,leaf:'leaf'}]);
  observation.read.mockResolvedValue({...f.snapshot,rows:[],absent:[f.owner]});
  const stopped = await census(f.site,result,{external:f.from,writers:f.at},f.at,'compatible');
  expect(stopped.valid).toBe(true);
  const final = JSON.parse(readFileSync(join(f.site.runDir,f.run,f.action,'act',stopped.writers.name),'utf8'));
  expect(final.final).toMatchObject([{session:f.sessionId,leaf:'leaf'}]);
});

test('capture requires live and transcript selections to agree', async () => {
  const matching = selectionCaptureFixture('matching',true);
  expect((await captureRoster(matching.site,matching.external,matching.from,matching.at,null,'compatible')).sessions[0]).toMatchObject(matching.selection);
  const different = selectionCaptureFixture('different',true);
  await expect(captureRoster(different.site,different.external,different.from,different.at,null,'compatible')).rejects.toThrow('invalid-session');
});

test('capture holds when neither live nor transcript selection exists', async () => {
  const f = selectionCaptureFixture('none',false);
  await expect(captureRoster(f.site,f.external,f.from,f.at,null,'compatible')).rejects.toThrow('invalid-session');
});


test('partial transcript selection may supplement live data but cannot contradict it', async () => {
  const f = selectionCaptureFixture('matching',true);
  const rows = readFileSync(f.file,'utf8').trimEnd().split('\n').map(line=>JSON.parse(line));
  const header = rows[0], model = rows[1], leaf = {...rows[3],parentId:'a'};
  const replace = () => { const next = `${f.file}.next`; writeFileSync(next,[header,model,leaf].map(row=>JSON.stringify(row)).join('\n')+'\n',{mode:0o600}); renameSync(next,f.file); };
  replace();
  expect((await captureRoster(f.site,f.external,f.from,f.at,null,'compatible')).sessions[0]).toMatchObject(f.selection);
  model.modelId = 'different';
  replace();
  await expect(captureRoster(f.site,f.external,f.from,f.at,null,'compatible')).rejects.toThrow('invalid-session');
});

test('keeps a socket-proven standalone broker in the migration roster without inventing a child',async()=>{
  const f=selectionCaptureFixture('matching',true);
  const broker={pid:55,birth:'broker'};
  const snapshot={...f.snapshot,coverage:'b'.repeat(64),auxiliaries:[{...broker,kind:'broker',uid:f.snapshot.uid}],
    brokers:[{...broker,clients:[f.sessionId]}],childPins:[]} as unknown as import('../deploy-ledger-writers').StrictSnapshot;
  const result=await rosterApi.captureLedgerRoster(f.site,f.external,f.from,f.site.role==='hub'?f.sessionId:null,async()=>snapshot);
  const evidence=JSON.parse(readFileSync(join(f.site.runDir,f.run,f.action,f.from.slot,result.writers.name),'utf8'));
  expect(evidence.brokers).toEqual([{...broker,session:f.sessionId}]);
  expect(evidence.children).toEqual([]);
});


function procStat(pid:number,state:string,birth:number){
  return `${pid} (process ) name) ${state} ${'0 '.repeat(18)}${birth} 0 0\n`;
}
function denyDescriptors(dir:string,code:string,before:()=>Promise<void>){
  const original=fsPromises.readdir;
  const spy=vi.spyOn(fsPromises,'readdir').mockImplementation((async (path:string,options?:never)=>{
    if(path!==join(dir,'fd'))return original(path,options);
    await before();throw Object.assign(Error(code),{code});
  }) as typeof original);
  onTestFinished(()=>{spy.mockRestore();syncBuiltinESMExports();});syncBuiltinESMExports();
}

test.each(['EACCES','ENOENT'])('Linux descriptor failure %s requires fresh exit evidence from the same process',async code=>{
  const root=mkdtempSync(join(tmpdir(),'proc-race-')),dir=join(root,'123'),stat=join(dir,'stat');
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));mkdirSync(dir);
  let after='';
  denyDescriptors(dir,code,async()=>{if(after)writeFileSync(stat,after);else unlinkSync(stat);});
  const scan=(next:string)=>{
    after=next;writeFileSync(stat,procStat(123,'S',42));
    return processEvidence.readProcDescriptors(root,process.getuid!());
  };
  for(const bad of [procStat(123,'S',42),procStat(123,'Z',43),procStat(124,'Z',42),'123 (p) Z 0'])
    expect(await scan(bad)).toEqual({rows:[],exited:[],unknown:[123]});
  for(const good of [procStat(123,'Z',42),''])expect(await scan(good)).toEqual({rows:[],exited:[{pid:123,birth:'linux:42'}],unknown:[]});
});

// Node reaps its own children. Hold the child under a parent that waits for
// SIGCHLD, but does not call waitpid until the descriptor scan is finished.
test('a real child becomes a zombie between the first stat and denied descriptor read',async()=>{
  const root=mkdtempSync(join(tmpdir(),'proc-child-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const parent=spawn('python3',['-u','-c',`
import os, signal, sys
ready, notify = os.pipe()
release, trigger = os.pipe()
signal.signal(signal.SIGCHLD, lambda *_: os.write(notify, b'Z'))
pid = os.fork()
if pid == 0:
    os.close(trigger)
    os.read(release, 1)
    os._exit(0)
print(pid)
sys.stdin.readline()
os.write(trigger, b'x')
os.read(ready, 1)
print('exited')
sys.stdin.readline()
print(os.waitpid(pid, 0)[0])
`]);
  const closed=once(parent,'close'),lines=createInterface({input:parent.stdout})[Symbol.asyncIterator]();
  onTestFinished(async()=>{parent.stdin.end();await closed;});
  const pid=Number((await lines.next()).value);expect(pid).toBeGreaterThan(0);
  const dir=join(root,String(pid)),stat=join(dir,'stat');mkdirSync(dir);
  if(process.platform==='linux')symlinkSync(`/proc/${pid}/stat`,stat);
  else writeFileSync(stat,procStat(pid,'S',42));
  const birth=readFileSync(stat,'utf8').split(') ').at(-1)!.split(' ')[19];
  denyDescriptors(dir,'EACCES',async()=>{
    parent.stdin.write('exit\n');expect((await lines.next()).value).toBe('exited');
    if(process.platform!=='linux'){
      const state=execFileSync('/bin/ps',['-p',String(pid),'-o','stat='],{encoding:'utf8'}).trim();
      expect(state.startsWith('Z')).toBe(true);writeFileSync(stat,procStat(pid,'Z',42));
    }
  });
  const result=await processEvidence.readProcDescriptors(root,process.getuid!());
  expect(result).toEqual({rows:[],exited:[{pid,birth:`linux:${birth}`}],unknown:[]});
  expect(readFileSync(stat,'utf8')).toContain(') Z ');
  parent.stdin.end('reap\n');expect(Number((await lines.next()).value)).toBe(pid);
  expect((await closed)[0]).toBe(0);
});
