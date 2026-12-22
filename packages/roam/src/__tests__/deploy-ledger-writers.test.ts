import { piSessionId } from "./deploy-session-fixture";
import {requireRecoveryCensus} from '../deploy-recovery-roster';
import {recoveryCensus} from '../deploy-roster';
import {claimIdLock} from '@spider/herdr/sessions/id-lock';
import {helperPins} from './deploy-helper-fixture';
import { withStartedWorker } from '../deploy-started-worker';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { processStartIdentity } from '@spider/herdr/jobs/handoff';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteRaw } from '@spider/db-core';
import { expect, it, onTestFinished } from 'vitest';
import type { SessionId, TerminalAddress } from '@spider/herdr/contracts';
import { deployFakes, fixtureBuild } from './deploy-fakes';
import { trialJournal } from './deploy-ledger-journal-fixture';
import { withMigrationRecord } from '../deploy-ledger-grant';
import { migrationOrdinal, replayMigration, type MigrationPorts, type MigrationSpec } from '../fleet-migration';
import { workerPins, type FleetSpec } from '../fleet-record';
import { artifactPath, canonicalJson, encodeRequest, type Request } from '../deploy-wire';
import type { ProcessSnapshot, RosterProcess } from '../deploy-processes';
import type { Session } from '../deploy-wire';
import { darwinDescriptors, darwinListeners, linuxDescriptors, linuxListeners } from '../deploy-ledger-descriptors';
import { authenticatedPreparationStep, excludePreSettlementWriters, formerWriters, formerWritersIndependent, requireWriterCoverage, observeLedgerWriters, readLedgerEvidence, type LedgerEvidence, type WriterIO } from '../deploy-ledger-writers';
import { bindLedgerWriterExclusion } from '../deploy-ledger-prepare';
import { bindRetirementWriterExclusion } from '../deploy-trial-worker';

const digest = 'a'.repeat(64), db = '/synthetic/spider.db', endpoint = '/synthetic/agent/intercom/broker.sock';
function fixture() {
  const { site, clock } = deployFakes(), uid = 501, boot = clock.boot;
  const inventory = { sources: { version: 1 as const, machine: site.machine, globalRoot: site.root, projects: [], repos: [], transcriptRoots: ['/sessions'], additional: [] }, stores: [db], state: ['/synthetic/config', '/synthetic/roam/journal.db'], replyBytes: 40, digest };
  const saved: Session[] = [], rows: RosterProcess[] = [];
  const snap: ProcessSnapshot = { boot, uid, rows, unknown: 0, jobs: [], busy: [], details: [], auxiliaries: [], holders: [], absent: [] };
  const evidence: LedgerEvidence = { claims: [], panes: [], groups: [], openSessions: [], files: [{ path: db, dev: 1n, ino: 2n }, { path: '/synthetic/config', dev: 1n, ino: 3n }, { path: '/synthetic/roam/journal.db', dev: 1n, ino: 4n }], runs: [], homes: [], bindings: [], feeds: [], sockets: [], pins: [], residents: [] };
  const table: string[] = [], handles = new Map<number, Awaited<ReturnType<WriterIO['descriptors']>>>();
  const io: WriterIO = {
    async former() { return { machine: site.machine, stores: [db], state: ['/synthetic/roam/journal.db'], transcripts: [] }; }, async table() { return table.join('\n'); }, async descriptors(pid) { return handles.get(pid) ?? []; },
    async probe(pid) { return table.some(line => line.startsWith(`${pid} `)) ? { uid, boot, birth: `p${pid}`, executable: digest } : null; },
    async snapshot() { return snap; }, async evidence() { return evidence; }
  };
  function processRow(pid: number, role: 'broker' | 'owner' | 'excluded', group = pid, parent = 1) {
    table.push(`${pid} ${parent} ${group} ${uid} ${role === 'owner' ? 'pi' : role === 'broker' ? 'node /old/intercom/broker.mjs' : 'other'}`);
    evidence.pins.push({ pid, birth: `p${pid}`, boot, uid, executable: digest, role });
  }
  processRow(2, 'excluded');
  function owner(pid: number) {
    processRow(pid, 'owner');
    const sessionId = piSessionId(pid) as SessionId, birth = `p${pid}`, identity = { pid, startIdentity: birth };
    const home = { sessionId, owner: { pid, birth }, machine: site.machine, role: 'ordinary' as const, epoch: 1, build: 'build' };
    const session: Session = { home, uid, boot, core: 'core', terminal: `t${pid}`, cwd: '/work', file: `/sessions/${sessionId}`, kind: 'managed', launcher: 'herdr-pane', createdAt: 1, provider: 'p', model: 'm', thinking: 'off' };
    saved.push(session);
    inventory.state.push(session.file);
    evidence.files.push({ path: session.file, dev: 1n, ino: BigInt(pid) });
    rows.push({
      home, process: { kind: 'live', pi: true, pid, birth, uid, executable: '/node' },
      presence: { ...identity, sessionId, version: 1, sessionFile: session.file, sessionName: null, kind: 'top-level', mode: 'interactive', hcAddress: 'address' as TerminalAddress, extensionArguments: [] },
      lock: { identity, bootId: boot, pendingOperationId: null, pendingFile: null, pendingCoreId: null, operationId: null },
      terminal: { id: session.terminal, address: 'address', core: 'core', createdAt: 1, pid, birth, cwd: '/work', members: [] }
    });
    evidence.panes.push({ session: sessionId, terminal: session.terminal, core: session.core, cwd: session.cwd, file: session.file });
    evidence.claims.push({ session: sessionId, pid, birth, boot });
    evidence.homes.push({ session: sessionId, machine: site.machine, epoch: 1 });
    evidence.bindings.push({ session: sessionId, root: '/work' });
    return session;
  }
  function broker(...clients: number[]) {
    processRow(30, 'broker');
    snap.auxiliaries = [{ pid: 30, birth: 'p30', kind: 'broker', uid }];
    evidence.sockets.push({ pid: 30, path: endpoint, clients });
  }
  return { site, evidence, io, owner, broker, processRow, handles, snap, inventory, saved, scan: () => observeLedgerWriters(site, saved, inventory, io) };
}

it('accepts a specifically authorized busy unchanged owner only during recovery observation',async()=>{
  const f=fixture(),session=f.owner(11);
  f.snap.rows[0].presence.turn={active:true,since:1,seq:1,renewedAt:2};
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  const scan=observeLedgerWriters as unknown as (site:typeof f.site,saved:typeof f.saved,inventory:typeof f.inventory,io:typeof f.io,
    options:{busyOwners:ReadonlySet<string>})=>ReturnType<typeof observeLedgerWriters>;
  expect((await scan(f.site,f.saved,f.inventory,f.io,{busyOwners:new Set([session.home.sessionId])})).unknown).toBe(0);
  expect((await scan(f.site,f.saved,f.inventory,f.io,{busyOwners:new Set(['other'])})).unknown).toBeGreaterThan(0);
});

it('discovers former writers without opening even an unsettled catalog',async()=>{
  const f=fixture(),root=mkdtempSync(join(tmpdir(),'independent-writers-'));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const roam=join(root,'roam'),agent=join(root,'agent');mkdirSync(roam,{mode:0o700});mkdirSync(agent,{mode:0o700});
  const catalog=join(root,'spider.db'),journal=join(roam,'journal.db');
  writeFileSync(catalog,'not sqlite',{mode:0o600});writeFileSync(`${catalog}-wal`,'',{mode:0o600});writeFileSync(`${catalog}-shm`,'',{mode:0o600});
  writeFileSync(journal,'not sqlite',{mode:0o600});
  const site={...f.site,root,agentDir:agent};
  await expect(formerWritersIndependent(site,[root])).resolves.toMatchObject({machine:site.machine,stores:[catalog],state:[journal]});
  await expect(formerWriters(site,[root])).rejects.toThrow();
});

it('excludes stray holders and uninhibited restarters before settlement, then closes inventory coverage',async()=>{
  const f=fixture(),root=mkdtempSync(join(tmpdir(),'pre-writers-'));onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const roam=join(root,'roam'),agent=join(root,'agent'),dir=join(root,'work','.spider');
  mkdirSync(roam,{recursive:true});mkdirSync(agent);mkdirSync(dir,{recursive:true});
  const global=join(root,'spider.db'),journal=join(roam,'journal.db'),stray=join(dir,'stray.db');
  for (const file of [global,journal,stray]) writeFileSync(file,'fixture',{mode:0o600});
  const site={...f.site,root,agentDir:agent},q={run:'run',action:digest,role:'act',verb:'db:settle',step:'prepare',target:site.machine} as Request;
  const former={machine:site.machine,stores:[global,stray],state:[journal],transcripts:[]};
  let held=false,inhibited=true,incomplete=false,otherHuman=false,ownerBirth:string|null=null,holderPid=555;const scanned:string[][]=[];
  const io={async former(){return former;},async roster(){return {owners:[{session:'saved',pid:71,birth:'old'}],stopped:['saved']};},
    async probe(pid:number){return pid===71?(ownerBirth?{birth:ownerBirth}:null):{birth:'step'};},async step(){return {pid:99,birth:'step'};},
    async restarters(){return inhibited?{strictness:'migration' as const,ok:true as const}:{strictness:'migration' as const,ok:false as const,reason:'unsafe'};},
    holders(paths:readonly string[]){scanned.push([...paths]);return Object.assign(new Map(held?[[stray,[holderPid]]]:[]),{fallbackProcesses:incomplete?1:0,otherHuman,requiresPrivate:otherHuman});}};
  expect(await excludePreSettlementWriters(site,q,[root],[],io)).toEqual(former);
  expect(scanned[0]).toContain(stray);
  held=true;await expect(excludePreSettlementWriters(site,q,[root],[],io)).rejects.toThrow('ledger-writer-incomplete');
  holderPid=99;await expect(excludePreSettlementWriters(site,q,[root],[],io)).resolves.toEqual(former);
  await expect(excludePreSettlementWriters(site,{...q,verb:'catalog:retire'},[root],[],io)).rejects.toThrow('ledger-writer-incomplete');held=false;
  ownerBirth='old';await expect(excludePreSettlementWriters(site,q,[root],[],io)).rejects.toThrow('ledger-writer-incomplete');
  ownerBirth='reused';await expect(excludePreSettlementWriters(site,q,[root],[],io)).resolves.toEqual(former);ownerBirth=null;
  incomplete=true;await expect(excludePreSettlementWriters(site,q,[root],[],io)).rejects.toThrow('ledger-writer-incomplete');incomplete=false;
  otherHuman=true;
  for (const dirPath of [root,roam,agent,join(root,'work'),dir]) chmodSync(dirPath,0o700);
  await expect(excludePreSettlementWriters(site,q,[root],[],io)).resolves.toEqual(former);
  chmodSync(stray,0o644);chmodSync(dir,0o755);
  await expect(excludePreSettlementWriters(site,q,[root],[],io)).resolves.toEqual(former);
  for(const [target,mode,restore] of [[stray,0o664,0o644],[stray,0o666,0o644],[dir,0o775,0o755],[dir,0o777,0o755]] as const){
    // Change only after the final scan so the initial inventory cannot catch it.
    let passes=0;
    const drift={...io,holders(paths:readonly string[]){
      const result=io.holders(paths);
      if(++passes===2)chmodSync(target,mode);
      return result;
    }};
    await expect(excludePreSettlementWriters(site,q,[root],[],drift)).rejects.toThrow('ledger-writer-incomplete');
    expect(passes).toBe(2);chmodSync(target,restore);
  }
  otherHuman=false;
  inhibited=false;await expect(excludePreSettlementWriters(site,q,[root],[],io)).rejects.toThrow('migration-restarters-required');
  const inventory={...f.inventory,sources:{...f.inventory.sources,machine:site.machine,globalRoot:root,transcriptRoots:[]},stores:[global],state:[journal]};
  expect(()=>requireWriterCoverage(site,inventory,former)).toThrow('ledger-writer-incomplete');
});

it('uses the independent writer exclusion for retirement including commit',async()=>{
  const f=fixture(),calls:string[]=[];
  const q={run:'run',action:digest,role:'act',verb:'catalog:retire',step:'prepare',target:f.site.machine} as Request;
  const exclude=bindRetirementWriterExclusion(f.site,{async exclusion(site,request,paths){
    expect(site).toEqual(f.site);expect(request).toEqual(q);expect(paths).toEqual([]);calls.push('independent');
    return {machine:site.machine,stores:[],state:[],transcripts:[]};
  }});
  await exclude(f.site,q,'check');await exclude(f.site,q,'commit');expect(calls).toEqual(['independent','independent']);
  await expect(bindRetirementWriterExclusion(f.site,undefined)(f.site,q,'commit')).rejects.toThrow();
});

function retirementGrant(f:ReturnType<typeof fixture>) {
  const uuid=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
  const sha=(v:unknown)=>createHash('sha256').update(canonicalJson(v)).digest('hex');
  const bytes=(v:unknown)=>Buffer.from(canonicalJson(v));
  const hash=(v:Buffer)=>createHash('sha256').update(v).digest('hex');
  const machines=Array.from({length:8},(_,n)=>uuid(n+1)), run=uuid(20), attempt=uuid(21), hub=machines[0], target=f.site.machine;
  const workers=Object.fromEntries(machines.map(id=>[id,sha(id)])), d=sha('release');
  const expected=bytes([{kind:'absent-registration'}]), protect=Buffer.alloc(0);
  const scope={cohort:machines.map((id,i)=>({id,core:`core-${i}`})),limits:Object.fromEntries(machines.map(id=>[id,{partBytes:1,planBytes:1}])),
    release:d,old:workers,helperManifestSha256:'a'.repeat(64),helper:helperPins(Object.keys(workers),d),policy:d,window:{start:1000,end:Number.MAX_SAFE_INTEGER},retire:{[target]:{expectSha256:hash(expected),protectSha256:hash(protect),
      counts:{absent:1,stub:0,legacy:0,staleBinding:0,orphanBinding:0}}}};
  const base:FleetSpec={version:2,run,hub,machines,readyAt:1000,archiveSha256:d,releaseSha256:d,schema:15,runtime:'node',...workerPins(run,workers),
    build:fixtureBuild,homes:[],rosterSha256:d,scopeSha256:d,authoritySha256:d,settings:workers,drainBudgetMs:120000};
  const spec:MigrationSpec={...base,version:3,generations:Object.fromEntries(machines.map(id=>[id,1])),cutPin:{attempt,sha256:d,bytes:42},
    cut:{id:'ledger-v15',mode:'trial',attempt,approval:d,scope:sha(scope),release:d,old:workers,helperManifestSha256:'a'.repeat(64),helper:helperPins(Object.keys(workers),d),policy:d,window:scope.window,environment:'isolated'}};
  const files=new Map<string,Buffer>();
  const ref=(name:string,content:Buffer,slot:string,action:string)=>({artifact:{name,sha256:hash(content),bytes:content.length},from:{run,action,slot}});
  const er=ref('expect.json',expected,'in',sha('expect')),pr=ref('protect.txt',protect,'in',sha('protect'));
  files.set(canonicalJson(er),expected);files.set(canonicalJson(pr),protect);
  const auth={scope:()=>scope,read:(_spec:unknown,_target:string,pin:unknown)=>{const b=files.get(canonicalJson(pin));if(!b)throw Error('missing');return b;}};
  const ports:MigrationPorts={actionId:(parent,machine,verb,inputSha256,ordinal)=>sha({parent,machine,verb,inputSha256,ordinal}),verify:()=>true,beforeIntent:async()=>true,retirement:auth};
  const journal=trialJournal(spec,ports);journal.stop();const parent=journal.begin('prepare');
  const document={version:1,verb:'db:settle',inventory:er},body=bytes(document);
  const input={machine:target,ref:ref('inputs.json',body,'inputs',sha('input'))};files.set(canonicalJson(input.ref),body);
  const verb='db:settle' as const,ordinal=migrationOrdinal('prepare',verb,0),action=ports.actionId(parent,target,verb,journal.log.specSha256,ordinal);
  journal.add({kind:'inputs',parent,verb,pin:input});
  journal.add({kind:'reserve',parent,target,verb,step:'prepare',input,inputsSha256:input.ref.artifact.sha256,sample:0,ordinal,action});
  journal.add({kind:'child',action});
  const state=replayMigration(journal.log,spec,ports),child=state.children.find(c=>c.action===action)!;
  const q:Request={version:1,run,target,parent,step:'prepare',verb,action,ordinal,role:'act',revision:child.revision,nonce:child.nonce,
    intentAt:child.intentAt,inputsSha256:child.inputsSha256,workerSha256:child.worker,specSha256:journal.log.specSha256,
    input:{name:'spec.json',sha256:journal.log.specSha256,bytes:bytes(spec).length}};
  const dir=mkdtempSync(join(tmpdir(),'retire-writer-'));onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  f.site.runDir=dir;
  const birth=processStartIdentity(process.pid)!;
  for(const [slot,name,content] of [['act','request.json',encodeRequest(q)],['act','started.json',bytes({pid:process.pid,birth})],['inputs','inputs.json',body]] as const) {
    const path=artifactPath(f.site,run,action,slot,name);mkdirSync(join(path,'..'),{recursive:true,mode:0o700});writeFileSync(path,content,{mode:0o600});
  }
  return {q,birth,log:journal.log,spec,ports};
}

it('recognizes only the worker authenticated by the child intent and birth', async () => {
  const f=fixture(), grant=retirementGrant(f);
  await expect(withMigrationRecord(grant.log,grant.spec,grant.ports,async()=>authenticatedPreparationStep(f.site,grant.q)))
    .resolves.toEqual({pid:process.pid,birth:grant.birth});
  await expect(withMigrationRecord(grant.log,grant.spec,grant.ports,async()=>authenticatedPreparationStep(f.site,{...grant.q,action:'f'.repeat(64)})))
    .rejects.toThrow();
});

it("another live Pi is not this broker's owner", async () => {
  const f = fixture(); f.owner(10); f.broker(11);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('binds settlement exclusion to the complete stopped writer census',async()=>{
  const f=fixture(), exclude=bindLedgerWriterExclusion({saved:async()=>[],io:async()=>f.io});
  await expect(exclude(f.site,f.inventory)).resolves.toBeUndefined();
  f.handles.set(2,[{path:'/elsewhere',dev:1n,ino:2n,deleted:false}]);
  await expect(exclude(f.site,f.inventory)).rejects.toThrow('preparation-held');
});
it('hidden alias or orphan group prevents quiet', async () => {
  const f = fixture(); f.handles.set(2, [{ path: '/elsewhere', dev: 1n, ino: 2n, deleted: false }]);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  f.handles.clear(); f.processRow(12, 'excluded', 13);
  f.evidence.runs.push({ session: 'other', status: 'done', pid: 13, birth: 'p13', host: null });
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('empty home row is not residence', async () => {
  const f = fixture(), session = f.owner(10); session.home.epoch = null; session.kind = 'resident'; f.evidence.homes = [];
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('a complete stopped scan resolves only the inventory gap', async () => {
  const f = fixture(); f.snap.unknown = 1; f.snap.unknownWriters = [{ kind: 'inventory-incomplete' }];
  const result = await f.scan();
  expect(result).toMatchObject({ unknown: 0, holders: [], brokers: [], unknownWriters: [] });
  expect(result.coverage).toMatch(/^[a-f0-9]{64}$/);
  f.snap.unknown = 2;
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('attributes a shared listener to exactly its connected owners', async () => {
  const f = fixture(); f.owner(10); f.owner(11); f.owner(12); f.broker(12, 10);
  f.snap.unknown = 2; f.snap.unknownWriters = [{ kind: 'inventory-incomplete' }, { kind: 'broker', pid: 30, birth: 'p30' }];
  expect(await f.scan()).toMatchObject({ unknown: 0, brokers: [{ pid: 30, birth: 'p30', clients: [piSessionId(10), piSessionId(12)] }] });
});

it('requires a matching authoritative resident and local binding', async () => {
  const f = fixture(), session = f.owner(10); session.kind = 'resident'; session.home.epoch = null; f.evidence.homes = [];
  f.evidence.residents.push({ session: piSessionId(10), machine: f.site.machine, root: '/work', file: `/sessions/${piSessionId(10)}` });
  expect((await f.scan()).unknown).toBe(0);
  f.evidence.bindings = [];
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('distinguishes an exited owner and run from a PID-less terminal record', async () => {
  const f = fixture(); f.owner(10); f.snap.rows = []; f.snap.absent = [{ pid: 10, birth: 'p10' }];
  f.evidence.pins.pop(); f.io.table = async () => '2 1 2 501 other';
  const probe = f.io.probe; f.io.probe = async pid => pid === 10 ? null : probe(pid);
  f.evidence.runs.push({ session: 'other', status: 'failed', pid: 21, host: 22, birth: 'p21' });
  expect((await f.scan()).unknown).toBe(0);
  f.evidence.runs[0].pid = null;
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  f.evidence.runs[0].birth=null;
  expect((await f.scan()).unknown).toBe(0);
});
it('retains only holders with the enrolled identity and a verified owner', async () => {
  const f = fixture(); f.owner(10);
  f.handles.set(10, [{ path: db, dev: 1n, ino: 2n, deleted: false }]);
  expect(await f.scan()).toMatchObject({ unknown: 0, holders: [{ pid: 10, birth: 'p10', path: db }] });
  f.handles.set(10, [{ path: db, dev: 1n, ino: 999n, deleted: false }]);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('does not treat a stale feed or an extra pending launch as stopped', async () => {
  const f = fixture(); f.evidence.feeds.push({ session: 'gone', pid: 18, birth: 'old', generation: 'g' });
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  f.evidence.feeds = []; f.snap.unknown = 2; f.snap.unknownWriters = [{ kind: 'inventory-incomplete' }, { kind: 'pending', session: 'gone' }];
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('rejects non-roster activity, unknown jobs and a reparented child', async () => {
  const f = fixture(); f.evidence.runs.push({ session: 'other', status: 'running', pid: 18, host: 19, birth: 'p18' });
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  f.evidence.runs = []; f.snap.busy = [{ session: 'other', kind: 'write', ageMs: 1 }];
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  f.snap.busy = []; f.evidence.groups.push(18); f.processRow(20, 'excluded', 18, 1);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  f.evidence.groups = []; f.evidence.pins.pop();
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('requires every enrolled file plus independent observations', async () => {
  const f = fixture(); f.evidence.files.pop();
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  const g = fixture(); delete g.io.evidence;
  expect((await g.scan()).unknown).toBeGreaterThan(0);
  const h = fixture(); h.inventory.stores = [];
  expect((await h.scan()).unknown).toBeGreaterThan(0);
});
it('rejects denied access, disappearing descriptors and process table drift', async () => {
  const f = fixture(); f.io.descriptors = async () => { throw Error('EACCES'); };
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  let open = true;
  f.io.descriptors = async () => { if (!open) return []; open = false; return [{ path: '/other', dev: 2n, ino: 9n, deleted: false }]; };
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  let first = true; f.io.table = async () => { if (!first) return ''; first = false; return '2 1 2 501 other'; };
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it.each(['uid', 'boot', 'birth', 'executable'] as const)('checks %s again after enumeration', async field => {
  const f = fixture(), read = f.io.probe;
  let changed = false;
  f.io.descriptors = async () => { changed = true; return []; };
  f.io.probe = async pid => {
    const identity = await read(pid);
    return !identity || !changed ? identity : { ...identity, [field]: field === 'uid' ? 502 : 'different' };
  };
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
function temporary() {
  const root = mkdtempSync(join(tmpdir(), 'ledger-writers-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
it('a verified live writer cannot stand in for a missing or invalid turn observation', async()=>{
  const f=fixture(),site={...f.site,runDir:temporary()};f.owner(11);
  const at={run:'00000000-0000-4000-8000-000000000001',action:digest,slot:'act'};
  mkdirSync(join(site.runDir,at.run,at.action,at.slot),{recursive:true,mode:0o700});
  async function sample(){
    const snapshot=await f.scan();expect(snapshot.unknown).toBe(0);
    return recoveryCensus(site,at,f.saved,new Set(),snapshot);
  }
  await expect(sample()).rejects.toThrow('invalid-session');
  const idle={active:false,seq:1,since:1,renewedAt:2};
  f.snap.rows[0].presence.turn={...idle,renewedAt:-1};
  await expect(sample()).rejects.toThrow('invalid-session');
  f.snap.rows[0].presence.turn=idle;
  await expect(sample()).resolves.toMatchObject({valid:true,unknown:0,turns:[{state:'idle'}]});
});
it('keeps the v14 successor turn unproven and requires its exact lock and verified tree',async()=>{
  const f=fixture(),site={...f.site,runDir:temporary()};f.owner(11);
  const at={run:'00000000-0000-4000-8000-000000000001',action:digest,slot:'act'};
  mkdirSync(join(site.runDir,at.run,at.action,at.slot),{recursive:true,mode:0o700});
  const tree={treeSha256:digest,build:fixtureBuild[0].slice('SPIDER_BUILD_ID='.length)};
  f.saved[0].home.build=tree.build;
  f.snap.rows[0].presence.build={sha:'dd8901f',builtAt:'2026-01-01T00:00:00.000Z',version:'1.2.3',dirty:false};
  const snapshot=await f.scan();expect(snapshot.unknown).toBe(0);
  const row=snapshot.rows[0],lock=row.lock!;
  const census=()=>recoveryCensus(site,at,f.saved,new Set(),snapshot,tree);
  row.lock={...lock,identity:{...lock.identity,startIdentity:'reused'}};
  expect(census).toThrow('invalid-session');row.lock=lock;
  row.presence.turn={active:false,seq:0,since:0,renewedAt:-1};
  expect(census).toThrow('invalid-session');delete row.presence.turn;
  const proof=census(),home=f.saved[0].home;
  expect(proof).toMatchObject({valid:false,unknown:1,turns:[{state:'unproven',reason:'v14-no-turn-renewal',seq:null,since:null,renewedAt:null,owner:home.owner}]});
  expect(()=>requireRecoveryCensus(proof,[home],home.sessionId,[],true)).toThrow('recovery-writer-unverified');
  expect(()=>requireRecoveryCensus(proof,[home],home.sessionId,[],true,tree)).not.toThrow();
  expect(()=>requireRecoveryCensus({...proof,unknown:2},[home],home.sessionId,[],true,tree)).toThrow('recovery-writer-unverified');
});
it('reads non-roster runs from a disposable v14 diagnostic copy', async () => {
  const f = fixture(), root = temporary(), file = join(root, 'spider.db'), config = join(root, 'config');
  const store = openSqliteRaw(file);
  try {
    store.exec(`CREATE TABLE session_bindings(session_id TEXT,worktree_root TEXT);
      CREATE TABLE session_homes(session_id TEXT,machine_id TEXT,epoch INTEGER,state TEXT,destination TEXT);
      CREATE TABLE runs(id TEXT,session_id TEXT,status TEXT,started_at INTEGER,pid INTEGER,host_pid INTEGER,pid_start_time TEXT);
      INSERT INTO runs VALUES('r','other','queued',1,NULL,11,NULL);`);
  } finally { store.close(); }
  chmodSync(file, 0o600); writeFileSync(config, '{}', { mode: 0o600 });
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  const journal = join(root, 'roam', 'journal.db'), history = openSqliteRaw(journal);
  try {
    history.exec(`CREATE TABLE roam_operations(operation_id TEXT, result_json TEXT);
      CREATE TABLE roam_operation_actions(operation_id TEXT,result_json TEXT);
      CREATE TABLE freeze_journal(state TEXT)`);
  } finally { history.close(); }
  chmodSync(journal, 0o600);
  const site = { ...f.site, root }, inventory = { ...f.inventory, stores: [file], state: [config, journal, root], sources: { ...f.inventory.sources, globalRoot: root, transcriptRoots: [root] } };
  const data = await readLedgerEvidence(site, inventory, async () => ({ pins: f.evidence.pins, residents: [] }), async () => []);
  expect(data.runs).toMatchObject([{ session: 'other', status: 'queued', pid: null, host: 11 }]);
  const io = { ...f.io, former: async () => ({ machine: site.machine, stores: [file], state: [journal], transcripts: [] }), evidence: async () => data };
  expect((await observeLedgerWriters(site, [], inventory, io)).unknown).toBeGreaterThan(0);
  data.runs = [];
  expect((await observeLedgerWriters(site, [], inventory, io)).unknown).toBe(0);
  const pending = openSqliteRaw(journal);
  try { pending.exec("INSERT INTO roam_operations VALUES('move',NULL)"); } finally { pending.close(); }
  await expect(readLedgerEvidence(site, inventory, async () => ({ pins: f.evidence.pins, residents: [] }), async () => [])).rejects.toThrow('ledger-writer-incomplete');
});
it('reads Linux proc links and closed mappings, and refuses a disappearing fd', async () => {
  const f = fixture(), root = temporary(), maps = join(root, 'maps'), fd = join(root, 'fd'), file = join(root, 'data');
  mkdirSync(fd); writeFileSync(file, 'content'); symlinkSync(file, join(fd, '3'));
  writeFileSync(maps, '1000-2000 r-xp 00000000 08:01 9 /other\n');
  const info = statSync(file, { bigint: true });
  expect(await linuxDescriptors(root)).toEqual([{ path: file, dev: info.dev, ino: info.ino, deleted: false }, { path: '/other', dev: 2049n, ino: 9n, deleted: false }]);
  f.io.descriptors = async () => linuxDescriptors(root);
  expect((await f.scan()).unknown).toBe(0);
  writeFileSync(maps, `1000-2000 rw-s 00000000 08:01 9 ${db}-wal (deleted)\n`);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  symlinkSync(join(root, 'missing'), join(fd, '4'));
  await expect(linuxDescriptors(root)).rejects.toThrow();
});
const record = (...fields: string[]) => fields.join('\0') + '\0\n';
it('requires complete Darwin file identities and preserves deleted WALs', async () => {
  const f = fixture(), base = record('p2') + record('ftxt', 'tREG', 'D0x1', 'i19', 'n/usr/bin/other');
  let output = base;
  f.io.descriptors = async pid => darwinDescriptors(output, pid);
  expect((await f.scan()).unknown).toBe(0);
  output += record('f4', 'tREG', 'D0x1', 'i55', `n${db}-wal (deleted)`);
  expect(darwinDescriptors(output, 2)[1]).toEqual({ path: `${db}-wal`, dev: 1n, ino: 55n, deleted: true });
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  expect(() => darwinDescriptors(base + record('f5', 'tREG', 'n/unknown'), 2)).toThrow();
  expect(() => darwinDescriptors(base.slice(0, -1), 2)).toThrow();
});
it('joins Linux listeners to both socket ends, not a nearby process', () => {
  const server = `u_str LISTEN 0 128 ${endpoint} 50 * 0 users:(("node",pid=30,fd=1))\nu_str ESTAB 0 0 ${endpoint} 51 * 52 users:(("node",pid=30,fd=2))\n`;
  const capture = server + `u_str ESTAB 0 0 * 52 ${endpoint} 51 users:(("pi",pid=10,fd=4))\n`;
  expect(linuxListeners(capture, endpoint)).toEqual([{ pid: 30, path: endpoint, clients: [10] }]);
  expect(linuxListeners('u_dgr UNCONN 0 0 * 1 * 0\n',endpoint)).toEqual([]);
  expect(linuxListeners(capture, '/absent')).toEqual([]);
  expect(() => linuxListeners(server, endpoint)).toThrow();
});
it('joins Darwin socket addresses to lsof owners and rejects invisible peers', () => {
  const files = record('p30') + record('f4', 'tunix', 'D0x50') + record('f5', 'tunix', 'D0x51');
  const capture = `50 stream 0 0 1 0 0 0 ${endpoint}\n51 stream 0 0 1 52 0 0 ${endpoint}\n52 stream 0 0 0 51 0 0\n`;
  const complete = files + record('p10') + record('f7', 'tunix', 'D0x52');
  expect(darwinListeners(capture, complete, endpoint)).toEqual([{ pid: 30, path: endpoint, clients: [10] }]);
  expect(darwinListeners(capture, complete, '/absent')).toEqual([]);
  expect(() => darwinListeners(capture, files, endpoint)).toThrow();
});
it('does not accept incomplete endpoint captures as proof of absence', () => {
  expect(() => linuxListeners('', endpoint)).toThrow();
  expect(() => darwinListeners('truncated', record('p2') + record('f3', 'tunix', 'D0x10'), endpoint)).toThrow();
});
it('holds when independent pane records disappear during a scan', async () => {
  const f = fixture(); f.owner(10);
  f.io.descriptors = async () => { f.evidence.panes = []; return []; };
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('requires a stopped resident to retain authoritative evidence', async () => {
  const f = fixture(), session = f.owner(10); session.home.epoch = null; session.kind = 'resident'; f.evidence.homes = [];
  f.snap.rows = []; f.snap.absent = [{ pid: 10, birth: 'p10' }]; f.evidence.pins.pop();
  f.io.table = async () => '2 1 2 501 other'; const probe = f.io.probe; f.io.probe = async pid => pid === 10 ? null : probe(pid);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('discovers a former writer without a roster or source inventory and rejects incomplete coverage', async () => {
  const root = temporary(), site = { ...deployFakes().site, root, agentDir: root };
  const catalog = join(root, 'spider.db'), journal = join(root, 'roam', 'journal.db'), project = join(root, 'old.db');
  const session = join(root, 'old.jsonl'), child = join(root, 'child.jsonl'), launch = join(root, 'launch.jsonl');
  const processFile = join(root, 'process.jsonl'), presence = join(root, 'herdr', 'processes', 'former.json');
  mkdirSync(join(root, 'herdr', 'processes'), { recursive: true, mode: 0o700 });
  writeFileSync(presence, JSON.stringify({ version: 1, pid: 31, startIdentity: 'old', sessionFile: processFile, sessionId: 'former', sessionName: null, kind: 'child', mode: 'print', hcAddress: null, extensionArguments: [] }), { mode: 0o600 });
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  for (const path of [session, child, launch, processFile]) writeFileSync(path, '{}\n', { mode: 0o600 });
  const write = (path: string, sql: string, args: string[]) => {
    const db = openSqliteRaw(path);
    try {
      const [schema, insert] = sql.split('|'); db.exec(schema); db.prepare(insert).run(...args);
    } finally { db.close(); }
    chmodSync(path, 0o600);
  };
  write(catalog, `CREATE TABLE run_routes(run_id TEXT,session_id TEXT,db_path TEXT);
    CREATE TABLE roam_locations(session_id TEXT,file TEXT);
    |INSERT INTO run_routes VALUES('ended','parent',?)`, [project]);
  const location = openSqliteRaw(catalog);
  try { location.prepare('INSERT INTO roam_locations VALUES(?,?)').run('parent', session); } finally { location.close(); }
  write(project, `CREATE TABLE runs(id TEXT,session_id TEXT); CREATE TABLE sessions(id TEXT,imported_from TEXT);
    INSERT INTO runs VALUES('ended','parent');|INSERT INTO sessions VALUES('child',?)`, [child]);
  write(journal, `CREATE TABLE roam_operations(result_json TEXT);CREATE TABLE roam_operation_actions(result_json TEXT);
    |INSERT INTO roam_operation_actions VALUES(?)`, [JSON.stringify({ launch: { sessionFile: launch } })]);
  const paths = await formerWriters(site, [root]);
  expect(paths.stores).toEqual([project, catalog].sort());
  expect(paths.transcripts).toEqual([child, launch, session, processFile].sort());
  const inventory = { ...fixture().inventory, sources: { ...fixture().inventory.sources, globalRoot: root, transcriptRoots: [root] }, stores: [catalog, project], state: [journal, session, child, launch, presence, processFile] };
  expect(() => requireWriterCoverage(site, inventory, paths)).not.toThrow();
  for (const missing of [project, session, launch, child, presence, processFile]) expect(() => requireWriterCoverage(site, {
    ...inventory, stores: inventory.stores.filter(p => p !== missing), state: inventory.state.filter(p => p !== missing),
  }, paths)).toThrow();
});
it('holds a stopped census when a former writer is missing from discovery', async () => {
  const f = fixture();
  f.io.former = async () => ({ machine: f.site.machine, stores: [db, '/retired.db'], state: ['/synthetic/roam/journal.db'], transcripts: [] });
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('rejects an owner holding a previously unseen store outside the enrolled roots', async () => {
  const f = fixture(); f.owner(10);
  f.handles.set(10, [{ path: '/retired/project.db-wal', dev: 7n, ino: 50n, deleted: false }]);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});

it('checks fresh same-user processes against protected files, ancestry and executable identity',async()=>{
  const f=fixture(),former=await f.io.former!();
  f.evidence.pins=[];f.evidence.files=f.evidence.files.filter(x=>x.path!=='/synthetic/config');
  const run='00000000-0000-4000-8000-000000000020';
  const basis={former,roots:[f.site.root],transcriptRoots:[],sessions:[],reobserve:f.io.former!,authority:{
    rosterSha256:digest,formerWritersSha256:digest,snapshot:{artifact:{name:'snapshot.json',bytes:1,sha256:digest},from:{run,action:'snapshot' as const,slot:'act'}}}};
  let command='editor',path='/bin/editor',held=false;
  f.io.holders=async()=>new Map(held?[[db,[2]]]:[]);
  f.io.table=async()=>`2 1 2 501 ${command}`;
  f.io.argv=async()=>[command];
  f.io.probe=async()=>({uid:501,boot:f.snap.boot,birth:'p2',executable:digest,path});
  const scan=async()=>(await observeLedgerWriters(f.site,[],basis,f.io)).unknown;
  expect(await scan()).toBe(0);
  f.handles.set(2,[{dev:1n,ino:2n,path:db,deleted:false}]);
  expect(await scan()).toBe(1);
  f.handles.clear();held=true;expect(await scan()).toBe(1);
  held=false;command='pi';expect(await scan()).toBe(1);
  command='editor';path='/bin/spider';expect(await scan()).toBe(1);
  path='/bin/editor';command='node /pkg/dist/roam/cli.mjs roam deploy-job';expect(await scan()).toBe(1);
  const dir=mkdtempSync(join(tmpdir(),'worker-'));
  onTestFinished(()=>rmSync(dir,{recursive:true,force:true}));
  f.site.runDir=dir;
  const slot='act',action=digest,pid=process.pid,birth='worker-birth';
  const q={run,action,slot,verb:'refresh' as const,inputsSha256:digest} as const;
  const file=(name:string)=>artifactPath(f.site,run,action,slot,name);
  mkdirSync(join(dir,run,action,slot),{recursive:true,mode:0o700});
  writeFileSync(file('request.json'),canonicalJson(q),{mode:0o600});
  f.io.table=async()=>`${pid} 1 ${pid} 501 ${command}`;
  f.io.probe=async()=>({uid:501,boot:f.snap.boot,birth,executable:digest,path:'/bin/node'});
  const worker=()=>withStartedWorker(q,slot,scan);
  expect(await worker()).toBe(1);
  writeFileSync(file('started.json'),canonicalJson({pid,birth}),{mode:0o600});
  expect(await scan()).toBe(1);
  expect(await worker()).toBe(0);
  writeFileSync(file('started.json'),canonicalJson({pid,birth:'reused'}));
  expect(await worker()).toBe(1);
});

it('recognizes only the started worker’s exact pending handoff at the second restart census',async()=>{
  const f=fixture(),root=mkdtempSync(join(tmpdir(),'restart-writers-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const site={...f.site,root,runDir:join(root,'runs')},row=f.owner(10),session=row.home.sessionId;
  const run='00000000-0000-4000-8000-000000000020',slot='act',action=digest,pid=process.pid,birth='worker-birth',boot=f.snap.boot;
  const q={run,action,slot,verb:'dispatch',inputsSha256:digest} as const;
  mkdirSync(join(site.runDir,run,action,slot),{recursive:true,mode:0o700});
  for(const [name,value] of [['request.json',q],['started.json',{pid,birth}]] as const)
    writeFileSync(artifactPath(site,run,action,slot,name),canonicalJson(value),{mode:0o600});
  const lock=await claimIdLock(join(root,'herdr'),session,{pid,startIdentity:birth},async()=>({kind:'absent'}),{bootId:async()=>boot});
  await lock.prepareHandoff(action,row.file,row.core);
  const stores=[join(root,'spider.db')],state=[join(root,'roam','journal.db')],former={machine:site.machine,stores,state,transcripts:[row.file]};
  const scope={roots:[root],transcriptRoots:['/sessions'],former,sessions:[row],reobserve:async()=>former,authority:{rosterSha256:digest,
    formerWritersSha256:digest,snapshot:{artifact:{name:'snapshot.json',bytes:1,sha256:digest},from:{run,action:'snapshot' as const,slot:'act'}}}};
  f.io.former=scope.reobserve;f.io.argv=async()=>['node'];f.io.holders=async()=>new Map();
  f.io.table=async()=>`${pid} 1 ${pid} 501 node /pkg/dist/roam/cli.mjs roam deploy-job`;
  f.io.probe=async id=>id===pid?{uid:501,boot,birth,executable:digest,path:'/bin/node'}:null;
  f.evidence.files=[...stores,...state,row.file].map((path,index)=>({path,dev:1n,ino:BigInt(index+1)}));
  f.evidence.pins=[];f.evidence.claims=[{session,pid,birth,boot}];
  const pending={kind:'pending',session,id:action},held={kind:'lock',session,pid,birth};
  Object.assign(f.snap,{rows:[],absent:[row.home.owner],unknown:2,unknownWriters:[pending,held]});
  const scan=(id:string)=>observeLedgerWriters(site,[row],scope,f.io,{preparing:{session,action:id}});
  expect((await scan(action)).unknown).toBeGreaterThan(0);
  await withStartedWorker(q,slot,async()=>{
    expect((await scan(action)).unknown).toBe(0);
    expect((await scan('b'.repeat(64))).unknown).toBeGreaterThan(0);
    f.snap.unknownWriters=[pending,{...held,birth:'other'}];expect((await scan(action)).unknown).toBeGreaterThan(0);
  });
});

it('preserves a named legacy broker refusal without leaking arbitrary census errors',async()=>{
  const f=fixture();
  f.io.evidence=async()=>{throw Error('v14-broker-silent');};
  await expect(f.scan()).rejects.toThrow('v14-broker-silent');
  f.io.evidence=async()=>{throw Error('v14-broker-not-a-code');};
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});

it.each(['', '-wal', '-shm', '-journal'])('never excludes a Herdr events listener holding a store%s', async suffix => {
  const f=fixture(),owner=f.owner(11),client=join(temporary(),'hc');
  writeFileSync(client,'client',{mode:0o755});
  f.evidence.pins.shift();
  const child={session:owner.home.sessionId,pid:12,birth:'p12',kind:'herdr-events' as const,argv0:client,
    argvPrefix:['events','--json'],clientSha256:createHash('sha256').update('client').digest('hex')};
  f.evidence.pins.push({pid:12,uid:f.snap.uid,boot:f.snap.boot,birth:'p12',role:'child',executable:digest,child});
  const former={machine:f.site.machine,stores:[db],state:['/synthetic/config','/synthetic/roam/journal.db'],transcripts:[owner.file]};
  const basis={authority:{},sessions:f.saved,roots:['/synthetic'],transcriptRoots:['/sessions'],former,reobserve:async()=>former} as unknown as import('../deploy-trial-authority').PreStopScope;
  f.io.former=basis.reobserve;
  f.io.table=async()=>`11 1 11 ${f.snap.uid} pi\n12 11 11 ${f.snap.uid} hc events --json`;
  f.io.probe=async pid=>({uid:f.snap.uid,boot:f.snap.boot,birth:`p${pid}`,executable:digest});
  f.io.argv=async()=>[client,'events','--json'];
  const scan=()=>observeLedgerWriters(f.site,f.saved,basis,f.io);
  f.io.holders=async()=>new Map();
  expect((await scan()).unknown).toBe(0);
  f.io.holders=async()=>new Map([[db+suffix,[12]]]);
  expect((await scan()).unknown).toBeGreaterThan(0);
  f.io.holders=async()=>new Map();
  const file={path:db+suffix,dev:1n,ino:suffix?77n:2n};
  if(suffix)f.evidence.files.push(file);
  expect((await scan()).unknown).toBe(0);
  f.handles.set(12,[{...file,deleted:false}]);
  expect((await scan()).unknown).toBeGreaterThan(0);
});
